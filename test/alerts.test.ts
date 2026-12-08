import { describe, it, expect } from 'vitest';
import { AlertManager, type Alert } from '../src/alerts.js';

function setup(opts = {}) {
  let t = 1_000_000;
  const sent: Alert[] = [];
  const m = new AlertManager({ send: async (a) => { sent.push(a); } }, { failuresBeforeAlert: 2, remindEvery: 3600_000, cooldown: 600_000, quietRecovery: false, ...opts }, () => t);
  return { m, sent, advance: (ms: number) => { t += ms; } };
}
const down = { key: 'http:api', ok: false, title: 'api is DOWN' } as const;
const up = { key: 'http:api', ok: true, title: 'api is back up' } as const;

describe('AlertManager', () => {
  it('waits for N failures before alerting, then alerts once', () => {
    const { m, sent } = setup();
    m.observe(down); expect(sent).toHaveLength(0);
    m.observe(down); expect(sent.map((a) => a.kind)).toEqual(['down']);
    m.observe(down); expect(sent).toHaveLength(1);
  });

  it('a single blip that recovers sends nothing', () => {
    const { m, sent } = setup();
    m.observe(down); m.observe(up);
    expect(sent).toHaveLength(0);
  });

  it('sends recovered with how long it was down', () => {
    const { m, sent, advance } = setup();
    m.observe(down); advance(60_000); m.observe(down); advance(120_000); m.observe(up);
    expect(sent.map((a) => a.kind)).toEqual(['down', 'recovered']);
    expect(sent[1]!.downFor).toBe(180_000);
  });

  it('reminds every remindEvery until acked', () => {
    const { m, sent, advance } = setup();
    m.observe(down); m.observe(down);
    advance(3600_000); m.tick();
    expect(sent.map((a) => a.kind)).toEqual(['down', 'reminder']);
    m.ack('http:api'); advance(3600_000); m.tick();
    expect(sent).toHaveLength(2);
  });

  it('escalates when severity gets worse', () => {
    const { m, sent } = setup({ failuresBeforeAlert: 1 });
    m.observe({ key: 'disk:/', ok: false, severity: 'warning', title: 'disk 82%' });
    m.observe({ key: 'disk:/', ok: false, severity: 'critical', title: 'disk 93%' });
    expect(sent.map((a) => a.kind)).toEqual(['down', 'escalated']);
  });

  it('rate limits events and counts what it skipped', () => {
    const { m, sent, advance } = setup();
    for (let i = 0; i < 5; i++) m.event({ key: 'log:x', severity: 'warning', title: 'Error' });
    advance(600_000);
    m.event({ key: 'log:x', severity: 'warning', title: 'Error' });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.suppressed).toBe(4);
  });

  it('mutes by key, prefix and everything, and mutes expire', () => {
    const { m, sent, advance } = setup({ failuresBeforeAlert: 1 });
    m.mute('http:*', 60_000);
    m.observe(down);
    expect(sent).toHaveLength(0);
    m.event({ key: 'log:y', severity: 'critical', title: 'boom' });
    expect(sent).toHaveLength(1);
    m.mute('*', 60_000);
    m.event({ key: 'log:z', severity: 'critical', title: 'boom' });
    expect(sent).toHaveLength(1);
    advance(61_000);
    expect(m.isMuted('log:z')).toBe(false);
  });

  it('per-check failuresBeforeAlert overrides the global one', () => {
    const { m, sent } = setup({ failuresBeforeAlert: 5 });
    m.observe({ ...down, failuresBeforeAlert: 1 });
    expect(sent).toHaveLength(1);
  });

  it('ids map back to keys', () => {
    const { m } = setup();
    m.observe(down);
    const id = m.snapshot()[0]!.id;
    expect(m.keyFor(String(id))).toBe('http:api');
  });
});
