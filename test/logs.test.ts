import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LogMatcher, FileTail, LineSplitter } from '../src/checks/logs.js';
import type { EventInput, Observation } from '../src/types.js';

function sink() {
  const events: EventInput[] = []; const obs: Observation[] = [];
  return { events, obs, s: { event: (e: EventInput) => events.push(e), observe: (o: Observation) => obs.push(o) } };
}
const base = { name: 'app', ignore: [], journalUser: false, file: '/x' };

describe('LogMatcher', () => {
  it('flags errors with the right severity and ignores normal lines', () => {
    const { events, s } = sink();
    const m = new LogMatcher(base, s);
    m.line('GET /health 200 3ms');
    m.line('Error: connect ECONNREFUSED 127.0.0.1:5432');
    m.line('FATAL: database is gone');
    m.line('{"level":50,"msg":"payment failed"}');
    expect(events.map((e) => e.severity)).toEqual(['warning', 'critical', 'warning']);
  });

  it('respects ignore rules and custom patterns', () => {
    const { events, s } = sink();
    const m = new LogMatcher({ ...base, ignore: ['expected error'], patterns: [{ match: 'payment declined', severity: 'critical', flags: 'i' }] }, s);
    m.line('this is an expected error');
    m.line('some error');
    m.line('Payment declined for order 7');
    expect(events).toHaveLength(1);
    expect(events[0]!.severity).toBe('critical');
  });

  it('detects error spikes and their end', () => {
    const { obs, s } = sink();
    let t = 0;
    const m = new LogMatcher({ ...base, spike: { count: 3, within: 60_000 } }, s, undefined, () => t);
    m.line('error 1'); m.line('error 2'); m.line('error 3');
    expect(obs.at(-1)).toMatchObject({ key: 'logspike:app', ok: false });
    t = 120_000; m.checkSpike();
    expect(obs.at(-1)).toMatchObject({ ok: true });
  });
});

describe('LineSplitter', () => {
  it('handles partial chunks', () => {
    const lines: string[] = [];
    const sp = new LineSplitter((l) => lines.push(l));
    sp.push('hel'); sp.push('lo\nwor'); sp.push('ld\n');
    expect(lines).toEqual(['hello', 'world']);
  });
});

describe('FileTail', () => {
  it('reads only new lines and survives rotation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'willow-'));
    const f = join(dir, 'app.log');
    writeFileSync(f, 'old line\n');
    const lines: string[] = [];
    const ft = new FileTail(f, (l) => lines.push(l), 60_000);
    await ft.start();
    appendFileSync(f, 'new 1\n');
    await ft.poll();
    renameSync(f, f + '.1');
    writeFileSync(f, 'after rotate\n');
    await ft.poll();
    ft.stop();
    expect(lines).toEqual(['new 1', 'after rotate']);
  });
});
