import { describe, it, expect, afterAll } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runHttpCheck } from '../src/checks/http.js';
import { parseCpuTimes, parseMeminfo } from '../src/checks/vitals.js';
import { parseConfig } from '../src/config.js';
import { handleIngest, Heartbeats } from '../src/ingest.js';
import type { EventInput, Observation } from '../src/types.js';

function sink() {
  const events: EventInput[] = []; const obs: Observation[] = [];
  return { events, obs, s: { event: (e: EventInput) => events.push(e), observe: (o: Observation) => obs.push(o) } };
}

let mode = 'ok';
const srv = createServer((req, res) => {
  if (mode === 'ok') { res.writeHead(200); res.end('{"ok":true}'); }
  else if (mode === '500') { res.writeHead(500); res.end('oops'); }
  else if (mode === 'body') { res.writeHead(200); res.end('maintenance'); }
  else setTimeout(() => { res.writeHead(200); res.end('{"ok":true}'); }, 300);
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`;
afterAll(() => srv.close());

const cfg = parseConfig(`http:\n  - name: api\n    url: ${url}\n    contains: '"ok":true'\n    slowMs: 150\n    timeout: 2s\n`).http[0]!;

describe('http check', () => {
  it('ok / 500 / wrong body / slow / down', async () => {
    const { obs, s } = sink();
    mode = 'ok'; await runHttpCheck(cfg, s);
    mode = '500'; await runHttpCheck(cfg, s);
    mode = 'body'; await runHttpCheck(cfg, s);
    mode = 'slow'; await runHttpCheck(cfg, s);
    await runHttpCheck({ ...cfg, url: 'http://127.0.0.1:1/' }, s);
    expect(obs.map((o) => [o.ok, o.title])).toEqual([
      [true, 'api is back up'],
      [false, 'api answered 500'],
      [false, 'api looks broken'],
      [false, 'api is slow'],
      [false, 'api is DOWN'],
    ]);
  });
});

describe('vitals parsing', () => {
  it('reads /proc/stat', () => {
    expect(parseCpuTimes('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3')).toEqual({ idle: 850, total: 1000 });
  });
  it('reads /proc/meminfo', () => {
    const m = parseMeminfo('MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\n');
    expect(m.memPct).toBe(75);
    expect(m.swapPct).toBe(25);
  });
});

describe('config', () => {
  it('fills defaults and expands env vars', () => {
    process.env.WILLOW_TEST_TOKEN = 'abcdefghijklmnopqrstuvwxyz';
    const c = parseConfig('ingest:\n  token: ${WILLOW_TEST_TOKEN}\nvitals: {}\n');
    expect(c.ingest!.token).toBe('abcdefghijklmnopqrstuvwxyz');
    expect(c.ingest!.port).toBe(3099);
    expect(c.alerts.remindEvery).toBe(7_200_000);
    expect(c.vitals!.disks![0]!.path).toBe('/');
  });
  it('explains mistakes', () => {
    expect(() => parseConfig('logs:\n  - name: x\n')).toThrow(/exactly one of file/);
    expect(() => parseConfig('http:\n  - name: x\n    url: nope\n')).toThrow(/http.0.url/);
  });
});

describe('ingest', () => {
  it('turns posts into events, or state when ok is given', () => {
    const { events, obs, s } = sink();
    handleIngest({ title: 'Payment webhook failed', severity: 'critical', source: 'shop' }, s);
    handleIngest({ title: 'queue backed up', severity: 'warning', key: 'queue', ok: false }, s);
    expect(events[0]!.title).toBe('shop: Payment webhook failed');
    expect(obs[0]).toMatchObject({ key: 'remote:queue', ok: false });
  });
  it('heartbeats go quiet and come back', () => {
    const { obs, s } = sink();
    let t = Date.now();
    const hb = new Heartbeats([{ name: 'backup', every: 3600_000, grace: 300_000, severity: 'critical' }], s, () => t);
    hb.beat('backup');
    t += 3600_000 + 400_000; hb.check();
    expect(obs.at(-1)).toMatchObject({ key: 'heartbeat:backup', ok: false });
    hb.beat('backup');
    expect(obs.at(-1)).toMatchObject({ ok: true });
  });
});
