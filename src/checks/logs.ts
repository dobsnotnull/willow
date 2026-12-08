import { open, stat } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import type { LogSourceConfig } from '../config.js';
import type { Severity, Sink } from '../types.js';

export const DEFAULT_PATTERNS: Array<{ match: string; severity: Severity; flags: string }> = [
  { match: String.raw`\b(fatal|panic|segfault|segmentation fault|out of memory|oom-kill|killed process|core dumped)\b`, severity: 'critical', flags: 'i' },
  { match: String.raw`(main process exited|failed with result|start request repeated too quickly)`, severity: 'critical', flags: 'i' },
  { match: String.raw`\b(error|err!|exception|uncaught|unhandled|traceback|econnrefused|etimedout)\b|"level":\s*(50|60)\b`, severity: 'warning', flags: 'i' },
];

interface CompiledRule { re: RegExp; severity: Severity; id: number }

/** Matches log lines against rules, detects spikes, and turns them into Willow events. */
export class LogMatcher {
  private readonly rules: CompiledRule[];
  private readonly ignore: RegExp[];
  private hits: number[] = [];
  private spiking = false;

  constructor(private readonly cfg: LogSourceConfig, private readonly sink: Sink, private readonly host?: string, private readonly now = Date.now) {
    this.rules = (cfg.patterns?.length ? cfg.patterns : DEFAULT_PATTERNS).map((p, id) => ({ re: new RegExp(p.match, p.flags), severity: p.severity, id }));
    this.ignore = cfg.ignore.map((s) => new RegExp(s, 'i'));
  }

  line(raw: string): void {
    const line = raw.trimEnd();
    if (!line || this.ignore.some((r) => r.test(line))) { this.checkSpike(); return; }
    const rule = this.rules.find((r) => r.re.test(line));
    if (!rule) { this.checkSpike(); return; }

    this.sink.event({
      key: `log:${this.cfg.name}:${rule.severity}${rule.id}`,
      severity: rule.severity,
      title: `${rule.severity === 'critical' ? 'Serious error' : 'Error'} in ${this.cfg.name} logs`,
      detail: line.length > 600 ? line.slice(0, 600) + '…' : line,
      host: this.host,
    });
    this.hits.push(this.now());
    this.checkSpike();
  }

  /** Error spike: "count" matches within "within". Recovers when the rate drops. */
  checkSpike(): void {
    const sp = this.cfg.spike;
    if (!sp) return;
    const t = this.now();
    this.hits = this.hits.filter((h) => h > t - sp.within);
    const key = `logspike:${this.cfg.name}`;
    if (this.hits.length >= sp.count) {
      this.spiking = true;
      this.sink.observe({ key, ok: false, severity: 'critical', failuresBeforeAlert: 1, host: this.host,
        title: `Error spike in ${this.cfg.name}: ${this.hits.length} errors in ${Math.round(sp.within / 60000)}m`, value: `${this.hits.length} errors` });
    } else if (this.spiking || this.hits.length === 0) {
      this.spiking = false;
      this.sink.observe({ key, ok: true, title: `${this.cfg.name} error rate back to normal`, value: `${this.hits.length} errors`, host: this.host });
    }
  }
}

/** Splits a stream of chunks into lines. */
export class LineSplitter {
  private buf = '';
  constructor(private readonly onLine: (l: string) => void) {}
  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      this.onLine(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
    if (this.buf.length > 64_000) { this.onLine(this.buf); this.buf = ''; }
  }
}

/** Follows a file like `tail -F`: survives rotation and truncation. Starts at the end. */
export class FileTail {
  private offset = -1;
  private ino = -1;
  private timer?: NodeJS.Timeout;
  private busy = false;
  private readonly split: LineSplitter;

  constructor(private readonly path: string, onLine: (l: string) => void, private readonly everyMs = 1000) {
    this.split = new LineSplitter(onLine);
  }

  async start(): Promise<void> {
    try { const s = await stat(this.path); this.offset = s.size; this.ino = s.ino; } catch { this.offset = 0; }
    this.timer = setInterval(() => void this.poll(), this.everyMs);
  }

  stop(): void { clearInterval(this.timer); }

  async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let s;
      try { s = await stat(this.path); } catch { return; }
      if (s.ino !== this.ino || s.size < this.offset) { this.ino = s.ino; this.offset = 0; } // rotated or truncated
      if (s.size === this.offset) return;
      const fh = await open(this.path, 'r');
      try {
        const len = Math.min(s.size - this.offset, 8 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, this.offset);
        this.offset += bytesRead;
        this.split.push(buf.subarray(0, bytesRead).toString('utf8'));
      } finally { await fh.close(); }
    } finally { this.busy = false; }
  }
}

/** Runs `journalctl -f` or `docker logs -f`, restarting it if it dies. */
export class CommandTail {
  private child?: ChildProcess;
  private stopped = false;

  constructor(private readonly cmd: string, private readonly args: string[], private readonly onLine: (l: string) => void, private readonly onDied: (msg: string) => void) {}

  start(): void {
    if (this.stopped) return;
    const split = new LineSplitter(this.onLine);
    const child = spawn(this.cmd, this.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout?.setEncoding('utf8').on('data', (d: string) => split.push(d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => split.push(d));
    child.on('error', (e) => this.onDied(`${this.cmd}: ${e.message}`));
    child.on('exit', (code) => {
      if (this.stopped) return;
      this.onDied(`${this.cmd} ${this.args.join(' ')} exited (${code})`);
      setTimeout(() => this.start(), 15_000);
    });
  }

  stop(): void { this.stopped = true; this.child?.kill(); }
}

export function startLogSource(cfg: LogSourceConfig, sink: Sink, host?: string): { stop(): void } {
  const matcher = new LogMatcher(cfg, sink, host);
  const spikeTimer = setInterval(() => matcher.checkSpike(), 30_000);
  const died = (msg: string) => sink.event({ key: `logsource:${cfg.name}`, severity: 'warning', title: `Can't read ${cfg.name} logs`, detail: msg, host });

  let tail: { stop(): void };
  if (cfg.file) {
    const ft = new FileTail(cfg.file, (l) => matcher.line(l));
    void ft.start();
    tail = ft;
  } else if (cfg.journal) {
    const args = ['-f', '-n', '0', '-o', 'cat', cfg.journalUser ? '--user-unit' : '-u', cfg.journal];
    const ct = new CommandTail('journalctl', args, (l) => matcher.line(l), died);
    ct.start();
    tail = ct;
  } else {
    const ct = new CommandTail('docker', ['logs', '-f', '--tail', '0', cfg.docker!], (l) => matcher.line(l), died);
    ct.start();
    tail = ct;
  }
  return { stop() { clearInterval(spikeTimer); tail.stop(); } };
}
