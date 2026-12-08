import type { EventInput, Observation, Severity, Sink } from './types.js';
import { formatDuration } from './duration.js';

export type AlertKind = 'down' | 'escalated' | 'reminder' | 'recovered' | 'event';

export interface Alert {
  id: number;           // short id for buttons (/ack 3, /mute 3 1h)
  kind: AlertKind;
  key: string;
  severity: Severity;
  title: string;
  detail?: string;
  host?: string;
  downFor?: number;     // ms, for reminders and recoveries
  suppressed?: number;  // similar events skipped by the cooldown
}

export interface Notifier {
  send(alert: Alert): Promise<void>;
}

export interface AlertOptions {
  failuresBeforeAlert: number;
  remindEvery: number;
  cooldown: number;
  quietRecovery: boolean;
}

export interface CheckState {
  id: number;
  key: string;
  ok: boolean;
  fails: number;
  severity: Severity;
  title: string;
  detail?: string;
  value?: string;
  host?: string;
  since: number;          // when the current state (ok or failing) began
  alerted: boolean;       // a "down" alert went out for this failure
  lastNotified: number;
  acked: boolean;
  lastSeen: number;
}

const RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

export class AlertManager implements Sink {
  readonly states = new Map<string, CheckState>();
  private readonly events = new Map<string, { last: number; suppressed: number }>();
  private readonly mutes = new Map<string, number>(); // key or prefix ("*" = everything) -> until
  private readonly ids = new Map<number, string>();
  private nextId = 1;

  constructor(
    private readonly notifier: Notifier,
    private readonly opts: AlertOptions,
    private readonly now: () => number = Date.now,
  ) {}

  private idFor(key: string): number {
    for (const [id, k] of this.ids) if (k === key) return id;
    const id = this.nextId++;
    this.ids.set(id, key);
    return id;
  }

  keyFor(idOrKey: string): string | undefined {
    const n = Number(idOrKey);
    if (Number.isInteger(n) && this.ids.has(n)) return this.ids.get(n);
    if (this.states.has(idOrKey)) return idOrKey;
    return undefined;
  }

  private dispatch(a: Omit<Alert, 'id'>): void {
    if (this.isMuted(a.key)) return;
    const alert: Alert = { ...a, id: this.idFor(a.key) };
    this.notifier.send(alert).catch((err) => console.error(`[willow] notify failed: ${(err as Error).message}`));
  }

  observe(o: Observation): void {
    const t = this.now();
    const sev = o.severity ?? 'critical';
    let s = this.states.get(o.key);
    if (!s) {
      s = {
        id: this.idFor(o.key), key: o.key, ok: true, fails: 0, severity: sev, title: o.title,
        since: t, alerted: false, lastNotified: 0, acked: false, lastSeen: t,
      };
      this.states.set(o.key, s);
    }
    s.lastSeen = t;
    s.value = o.value;
    s.host = o.host ?? s.host;

    if (o.ok) {
      const wasAlerted = s.alerted;
      const downFor = t - s.since;
      if (!s.ok) s.since = t;
      s.ok = true; s.fails = 0; s.alerted = false; s.acked = false;
      s.title = o.title; s.detail = o.detail; s.severity = sev;
      if (wasAlerted && !this.opts.quietRecovery) {
        this.dispatch({ kind: 'recovered', key: o.key, severity: 'info', title: o.title, detail: o.detail, host: s.host, downFor });
      }
      return;
    }

    if (s.ok) { s.since = t; s.ok = false; s.fails = 0; }
    s.fails++;
    const prevSev = s.severity;
    s.severity = sev; s.title = o.title; s.detail = o.detail;
    const needed = o.failuresBeforeAlert ?? this.opts.failuresBeforeAlert;

    if (!s.alerted) {
      if (s.fails >= needed) {
        s.alerted = true; s.lastNotified = t;
        this.dispatch({ kind: 'down', key: o.key, severity: sev, title: o.title, detail: o.detail, host: s.host });
      }
      return;
    }
    if (RANK[sev] > RANK[prevSev]) {
      s.lastNotified = t; s.acked = false;
      this.dispatch({ kind: 'escalated', key: o.key, severity: sev, title: o.title, detail: o.detail, host: s.host, downFor: t - s.since });
    }
  }

  event(e: EventInput): void {
    const t = this.now();
    const ev = this.events.get(e.key);
    if (ev && t - ev.last < this.opts.cooldown) { ev.suppressed++; return; }
    const suppressed = ev?.suppressed ?? 0;
    this.events.set(e.key, { last: t, suppressed: 0 });
    this.dispatch({ kind: 'event', key: e.key, severity: e.severity, title: e.title, detail: e.detail, host: e.host, suppressed });
  }

  /** Call every few seconds: sends reminders for problems nobody has acked. */
  tick(): void {
    const t = this.now();
    for (const s of this.states.values()) {
      if (s.ok || !s.alerted || s.acked) continue;
      if (t - s.lastNotified >= this.opts.remindEvery) {
        s.lastNotified = t;
        this.dispatch({ kind: 'reminder', key: s.key, severity: s.severity, title: s.title, detail: s.detail, host: s.host, downFor: t - s.since });
      }
    }
    for (const [k, until] of this.mutes) if (until <= t) this.mutes.delete(k);
  }

  ack(key: string): boolean {
    const s = this.states.get(key);
    if (!s || s.ok) return false;
    s.acked = true;
    return true;
  }

  mute(keyOrPrefix: string, forMs: number): void { this.mutes.set(keyOrPrefix, this.now() + forMs); }
  unmute(keyOrPrefix?: string): void { keyOrPrefix ? this.mutes.delete(keyOrPrefix) : this.mutes.clear(); }

  isMuted(key: string): boolean {
    const t = this.now();
    for (const [k, until] of this.mutes) {
      if (until <= t) continue;
      if (k === '*' || k === key || (k.endsWith('*') && key.startsWith(k.slice(0, -1)))) return true;
    }
    return false;
  }

  listMutes(): Array<{ key: string; left: string }> {
    const t = this.now();
    return [...this.mutes].filter(([, u]) => u > t).map(([key, u]) => ({ key, left: formatDuration(u - t) }));
  }

  snapshot(): CheckState[] {
    return [...this.states.values()].sort((a, b) =>
      Number(a.ok) - Number(b.ok) || RANK[b.severity] - RANK[a.severity] || a.key.localeCompare(b.key));
  }
}
