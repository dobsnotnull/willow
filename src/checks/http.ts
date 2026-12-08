import { connect } from 'node:tls';
import type { HttpCheckConfig } from '../config.js';
import type { Sink } from '../types.js';

export async function runHttpCheck(c: HttpCheckConfig, sink: Sink, host?: string): Promise<void> {
  const key = `http:${c.name}`;
  const started = performance.now();
  let res: Response;
  try {
    res = await fetch(c.url, {
      method: c.method, headers: c.headers, body: c.body,
      signal: AbortSignal.timeout(c.timeout), redirect: 'manual',
    });
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    const reason = e.name === 'TimeoutError' ? `no answer after ${c.timeout / 1000}s`
      : e.cause?.code ?? e.cause?.message ?? e.message;
    sink.observe({ key, ok: false, severity: 'critical', title: `${c.name} is DOWN`, detail: `${c.url}\n${reason}`, value: 'down', host, failuresBeforeAlert: c.failuresBeforeAlert });
    return;
  }
  const ms = Math.round(performance.now() - started);
  const text = c.contains ? await res.text().catch(() => '') : (await res.body?.cancel(), '');

  const okStatus = c.expectStatus === undefined ? res.status < 400
    : (Array.isArray(c.expectStatus) ? c.expectStatus : [c.expectStatus]).includes(res.status);
  if (!okStatus) {
    sink.observe({ key, ok: false, severity: res.status >= 500 ? 'critical' : 'warning', title: `${c.name} answered ${res.status}`, detail: c.url, value: `HTTP ${res.status}`, host, failuresBeforeAlert: c.failuresBeforeAlert });
  } else if (c.contains && !text.includes(c.contains)) {
    sink.observe({ key, ok: false, severity: 'critical', title: `${c.name} looks broken`, detail: `${c.url}\nThe page no longer contains "${c.contains}"`, value: 'bad body', host, failuresBeforeAlert: c.failuresBeforeAlert });
  } else if (c.slowMs && ms > c.slowMs) {
    sink.observe({ key, ok: false, severity: 'warning', title: `${c.name} is slow`, detail: `${c.url}\nTook ${ms}ms (limit ${c.slowMs}ms)`, value: `${ms}ms`, host, failuresBeforeAlert: c.failuresBeforeAlert });
  } else {
    sink.observe({ key, ok: true, title: `${c.name} is back up`, detail: c.url, value: `${ms}ms`, host });
  }

  if (c.url.startsWith('https://')) {
    const days = await certDaysLeft(c.url, c.timeout).catch(() => undefined);
    if (days !== undefined) {
      const skey = `ssl:${c.name}`;
      if (days < c.sslWarnDays) {
        sink.observe({ key: skey, ok: false, severity: days < 3 ? 'critical' : 'warning', failuresBeforeAlert: 1, host,
          title: days <= 0 ? `${c.name} SSL certificate has EXPIRED` : `${c.name} SSL certificate expires in ${Math.floor(days)} days`,
          detail: c.url, value: `${Math.floor(days)}d` });
      } else {
        sink.observe({ key: skey, ok: true, title: `${c.name} SSL certificate renewed`, detail: `${Math.floor(days)} days left`, value: `${Math.floor(days)}d`, host });
      }
    }
  }
}

export function certDaysLeft(url: string, timeoutMs: number): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = connect({ host: u.hostname, port: Number(u.port || 443), servername: u.hostname, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      if (!cert?.valid_to) return reject(new Error('no certificate'));
      resolve((new Date(cert.valid_to).getTime() - Date.now()) / 86_400_000);
    });
    sock.on('error', reject);
    sock.on('timeout', () => { sock.destroy(); reject(new Error('tls timeout')); });
  });
}
