/**
 * Keeps a sliding window of (time, value) samples and fits a straight line through them,
 * so Willow can warn "disk full in ~5h" before it actually happens.
 */
export class Trend {
  private samples: Array<[number, number]> = [];

  constructor(private readonly windowMs: number, private readonly minSpanMs = 10 * 60_000) {}

  add(t: number, v: number): void {
    this.samples.push([t, v]);
    const cutoff = t - this.windowMs;
    while (this.samples.length && this.samples[0]![0] < cutoff) this.samples.shift();
  }

  get size(): number { return this.samples.length; }

  /** Least-squares fit. slope is per millisecond. r2 says how straight the line is (0..1). */
  fit(): { slope: number; intercept: number; r2: number } | undefined {
    const n = this.samples.length;
    if (n < 5) return undefined;
    const first = this.samples[0]![0];
    const span = this.samples[n - 1]![0] - first;
    if (span < this.minSpanMs) return undefined;
    let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (const [t, v] of this.samples) {
      const x = t - first;
      sx += x; sy += v; sxx += x * x; sxy += x * v; syy += v * v;
    }
    const den = n * sxx - sx * sx;
    if (den === 0) return undefined;
    const slope = (n * sxy - sx * sy) / den;
    const intercept = (sy - slope * sx) / n - slope * first;
    const vy = n * syy - sy * sy;
    const r2 = vy === 0 ? 0 : ((n * sxy - sx * sy) ** 2) / (den * vy);
    return { slope, intercept, r2 };
  }

  /** Hours until the value reaches `limit` if the trend continues; undefined if not rising or too noisy. */
  hoursUntil(limit: number, now: number, minR2 = 0.6): number | undefined {
    const f = this.fit();
    if (!f || f.slope <= 0 || f.r2 < minR2) return undefined;
    const current = f.slope * now + f.intercept;
    if (current >= limit) return 0;
    return (limit - current) / f.slope / 3_600_000;
  }

  average(sinceMs: number, now: number): number | undefined {
    const xs = this.samples.filter(([t]) => t >= now - sinceMs).map(([, v]) => v);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
  }
}
