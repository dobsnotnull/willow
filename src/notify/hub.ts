import type { Alert, Notifier } from '../alerts.js';

/**
 * Agent mode: instead of talking to Telegram, forward everything to a central Willow (the hub)
 * so many servers can share one bot. Recoveries keep working because we send state (ok true/false).
 */
export class HubNotifier implements Notifier {
  constructor(private readonly url: string, private readonly token: string, private readonly host: string) {}
  async send(a: Alert): Promise<void> {
    const state = a.kind === 'event' ? undefined : a.kind !== 'recovered' ? false : true;
    const res = await fetch(new URL('/ingest', this.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ title: a.title, severity: a.kind === 'recovered' ? 'info' : a.severity, detail: a.detail,
        key: `${this.host}:${a.key}`, ok: state, host: this.host, source: this.host }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`hub answered ${res.status}`);
  }
}
