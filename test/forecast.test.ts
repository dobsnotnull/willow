import { describe, it, expect } from 'vitest';
import { Trend } from '../src/forecast.js';

describe('Trend', () => {
  it('predicts when a steadily filling disk hits 100%', () => {
    const tr = new Trend(6 * 3600_000);
    const t0 = 0;
    // 1% per 10 minutes, from 50%
    for (let i = 0; i <= 12; i++) tr.add(t0 + i * 600_000, 50 + i);
    const now = t0 + 12 * 600_000; // at 62%
    const h = tr.hoursUntil(100, now)!;
    expect(h).toBeCloseTo((38 * 10) / 60, 1);
  });

  it('says nothing for flat or falling usage', () => {
    const tr = new Trend(6 * 3600_000);
    for (let i = 0; i <= 12; i++) tr.add(i * 600_000, 60 - i * 0.1);
    expect(tr.hoursUntil(100, 12 * 600_000)).toBeUndefined();
  });

  it('ignores noise', () => {
    const tr = new Trend(6 * 3600_000);
    const vals = [50, 70, 45, 72, 48, 69, 51, 73, 46, 70];
    vals.forEach((v, i) => tr.add(i * 600_000, v));
    expect(tr.hoursUntil(100, 9 * 600_000)).toBeUndefined();
  });

  it('needs enough history', () => {
    const tr = new Trend(6 * 3600_000);
    for (let i = 0; i < 10; i++) tr.add(i * 1000, 50 + i);
    expect(tr.fit()).toBeUndefined();
  });

  it('averages over a window', () => {
    const tr = new Trend(3600_000);
    tr.add(0, 10); tr.add(1000, 90); tr.add(2000, 100);
    expect(tr.average(1500, 2000)).toBe(95);
  });
});
