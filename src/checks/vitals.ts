import { readFile, readdir, statfs } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cpus, loadavg } from 'node:os';
import type { VitalsConfig } from '../config.js';
import type { Severity, Sink } from '../types.js';
import { Trend } from '../forecast.js';
import { formatDuration } from '../duration.js';

const exec = promisify(execFile);

export function parseCpuTimes(procStat: string): { idle: number; total: number } {
  const line = procStat.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) throw new Error('no cpu line in /proc/stat');
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (n[3] ?? 0) + (n[4] ?? 0); // idle + iowait
  const total = n.slice(0, 8).reduce((a, b) => a + b, 0); // without guest (already in user)
  return { idle, total };
}

export function parseMeminfo(text: string): { memPct: number; swapPct?: number; totalMb: number } {
  const kv: Record<string, number> = {};
  for (const l of text.split('\n')) {
    const m = /^(\w+):\s+(\d+)/.exec(l);
    if (m) kv[m[1]!] = Number(m[2]);
  }
  const total = kv.MemTotal ?? 0;
  const avail = kv.MemAvailable ?? (kv.MemFree ?? 0) + (kv.Cached ?? 0) + (kv.Buffers ?? 0);
  const swapT = kv.SwapTotal ?? 0;
  return {
    memPct: total ? ((total - avail) / total) * 100 : 0,
    swapPct: swapT ? ((swapT - (kv.SwapFree ?? 0)) / swapT) * 100 : undefined,
    totalMb: total / 1024,
  };
}

function level(v: number, t: { warn: number; crit: number }): Severity | undefined {
  return v >= t.crit ? 'critical' : v >= t.warn ? 'warning' : undefined;
}

const pct = (v: number) => `${v.toFixed(0)}%`;

export class VitalsMonitor {
  private lastCpu?: { idle: number; total: number };
  private cpuTrend = new Trend(60 * 60_000);
  private memTrend = new Trend(2 * 3600_000, 20 * 60_000);
  private diskTrends = new Map<string, Trend>();

  constructor(private readonly cfg: VitalsConfig, private readonly sink: Sink, private readonly host?: string) {}

  async run(): Promise<void> {
    const now = Date.now();
    await Promise.all([
      this.cpu(now), this.memory(now), this.disks(now), this.load(), this.processes(), this.systemd(),
    ].map((p) => p.catch((e) => console.error(`[willow] vitals: ${(e as Error).message}`))));
  }

  private async cpu(now: number) {
    const t = this.cfg.cpu;
    if (!t) return;
    const cur = parseCpuTimes(await readFile('/proc/stat', 'utf8'));
    const prev = this.lastCpu;
    this.lastCpu = cur;
    if (!prev || cur.total === prev.total) return;
    const busy = 100 * (1 - (cur.idle - prev.idle) / (cur.total - prev.total));
    this.cpuTrend.add(now, busy);
    const avg = this.cpuTrend.average(t.for, now) ?? busy;
    const sev = level(avg, t);
    this.sink.observe(sev
      ? { key: 'cpu', ok: false, severity: sev, title: `CPU has been at ${pct(avg)} for ${formatDuration(t.for)}`, value: pct(busy), host: this.host, failuresBeforeAlert: 1 }
      : { key: 'cpu', ok: true, title: `CPU back to normal (${pct(avg)})`, value: pct(busy), host: this.host });
  }

  private async memory(now: number) {
    const t = this.cfg.memory;
    const m = parseMeminfo(await readFile('/proc/meminfo', 'utf8'));
    if (t) {
      this.memTrend.add(now, m.memPct);
      const sev = level(m.memPct, t);
      if (sev) {
        this.sink.observe({ key: 'memory', ok: false, severity: sev, title: `Memory at ${pct(m.memPct)}`, value: pct(m.memPct), host: this.host });
      } else {
        const h = this.memTrend.hoursUntil(100, now, 0.8);
        if (h !== undefined && h < t.forecastHours) {
          this.sink.observe({ key: 'memory', ok: false, severity: 'warning', failuresBeforeAlert: 3, host: this.host,
            title: `Memory keeps climbing: full in about ${formatDuration(h * 3600_000)}`,
            detail: `Now ${pct(m.memPct)}. Looks like a memory leak somewhere.`, value: pct(m.memPct) });
        } else {
          this.sink.observe({ key: 'memory', ok: true, title: `Memory back to normal (${pct(m.memPct)})`, value: pct(m.memPct), host: this.host });
        }
      }
    }
    if (this.cfg.swap && m.swapPct !== undefined) {
      const sev = level(m.swapPct, this.cfg.swap);
      this.sink.observe(sev
        ? { key: 'swap', ok: false, severity: sev, title: `Swap at ${pct(m.swapPct)}`, value: pct(m.swapPct), host: this.host }
        : { key: 'swap', ok: true, title: `Swap back to normal`, value: pct(m.swapPct), host: this.host });
    }
  }

  private async disks(now: number) {
    for (const d of this.cfg.disks ?? []) {
      const key = `disk:${d.path}`;
      let s;
      try { s = await statfs(d.path); } catch (e) {
        this.sink.observe({ key, ok: false, severity: 'critical', title: `Can't read disk ${d.path}`, detail: (e as Error).message, host: this.host });
        continue;
      }
      const used = s.blocks - s.bfree;
      const usedPct = (used / (used + s.bavail)) * 100;
      const freeGb = (s.bavail * s.bsize) / 1e9;
      let trend = this.diskTrends.get(d.path);
      if (!trend) this.diskTrends.set(d.path, (trend = new Trend(6 * 3600_000)));
      trend.add(now, usedPct);
      const sev = level(usedPct, d);
      const h = trend.hoursUntil(100, now);
      const value = `${pct(usedPct)} (${freeGb.toFixed(1)} GB free)`;
      if (sev) {
        this.sink.observe({ key, ok: false, severity: sev, title: `Disk ${d.path} is ${pct(usedPct)} full`,
          detail: `${freeGb.toFixed(1)} GB free${h !== undefined ? `, full in about ${formatDuration(h * 3600_000)}` : ''}`, value, host: this.host, failuresBeforeAlert: 1 });
      } else if (h !== undefined && h < d.forecastHours) {
        this.sink.observe({ key, ok: false, severity: h < 2 ? 'critical' : 'warning', failuresBeforeAlert: 1, host: this.host,
          title: `Disk ${d.path} will be full in about ${formatDuration(h * 3600_000)}`,
          detail: `Now ${pct(usedPct)}, ${freeGb.toFixed(1)} GB free, and filling up fast.`, value });
      } else {
        this.sink.observe({ key, ok: true, title: `Disk ${d.path} is fine again (${pct(usedPct)})`, value, host: this.host });
      }
    }
  }

  private async load() {
    const l = this.cfg.load;
    if (!l) return;
    const per = (loadavg()[1] ?? 0) / Math.max(1, cpus().length); // 5 minute average
    const sev = per >= l.critPerCore ? 'critical' : per >= l.warnPerCore ? 'warning' : undefined;
    this.sink.observe(sev
      ? { key: 'load', ok: false, severity: sev, title: `Server overloaded (load ${per.toFixed(2)} per core)`, value: per.toFixed(2), host: this.host }
      : { key: 'load', ok: true, title: `Load back to normal`, value: per.toFixed(2), host: this.host });
  }

  private async processes() {
    if (!this.cfg.processes?.length) return;
    const cmdlines = await listCmdlines();
    for (const p of this.cfg.processes) {
      const count = cmdlines.filter((c) => c.includes(p.match)).length;
      const key = `process:${p.name}`;
      this.sink.observe(count >= p.min
        ? { key, ok: true, title: `${p.name} is running again`, value: `${count} running`, host: this.host }
        : { key, ok: false, severity: 'critical', title: `${p.name} is not running`, detail: `No process matching "${p.match}"`, value: 'stopped', host: this.host });
    }
  }

  private async systemd() {
    for (const u of this.cfg.systemd ?? []) {
      const unit = typeof u === 'string' ? u : u.unit;
      const user = typeof u === 'string' ? false : u.user;
      const args = [...(user ? ['--user'] : []), 'is-active', unit];
      const state = await exec('systemctl', args).then((r) => r.stdout.trim(), (e) => String(e.stdout ?? 'unknown').trim() || 'unknown');
      const key = `systemd:${unit}`;
      this.sink.observe(state === 'active'
        ? { key, ok: true, title: `${unit} is active again`, value: state, host: this.host }
        : { key, ok: false, severity: state === 'activating' || state === 'reloading' ? 'warning' : 'critical', title: `Service ${unit} is ${state}`, value: state, host: this.host });
    }
  }
}

async function listCmdlines(): Promise<string[]> {
  const out: string[] = [];
  const self = String(process.pid);
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid) || pid === self) continue;
    try {
      const c = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replaceAll('\0', ' ').trim();
      if (c) out.push(c);
    } catch { /* process exited */ }
  }
  return out;
}
