import { createServer, type IncomingMessage, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { HeartbeatConfig } from './config.js';
import type { Sink } from './types.js';
import { formatDuration } from './duration.js';

const body = z.object({
  title: z.string().min(1).max(300),
  severity: z.enum(['info', 'warning', 'critical']).default('warning'),
  detail: z.string().max(4000).optional(),
  source: z.string().max(100).optional(),   // app/service name
  key: z.string().max(200).optional(),      // group similar events; required for ok:true
  ok: z.boolean().optional(),               // set to send state (down/recovered) instead of a one-shot event
  host: z.string().max(100).optional(),
  value: z.string().max(100).optional(),
});

export type IngestBody = z.infer<typeof body>;

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Feeds an ingest payload into the alert pipeline. Exported for tests and the hub. */
export function handleIngest(b: IngestBody, sink: Sink): void {
  const source = b.source ?? 'app';
  const key = `ingest:${source}:${b.key ?? b.title}`;
  if (b.ok !== undefined) {
    sink.observe({ key: b.key ? `remote:${b.key}` : key, ok: b.ok, severity: b.severity, title: b.title, detail: b.detail, host: b.host, value: b.value, failuresBeforeAlert: 1 });
  } else {
    sink.event({ key, severity: b.severity, title: b.source ? `${b.source}: ${b.title}` : b.title, detail: b.detail, host: b.host });
  }
}

export class Heartbeats {
  private readonly last = new Map<string, number>();
  private readonly started = Date.now();
  constructor(private readonly beats: HeartbeatConfig[], private readonly sink: Sink, private readonly now = Date.now) {}

  has(name: string): boolean { return this.beats.some((b) => b.name === name); }

  beat(name: string): void {
    this.last.set(name, this.now());
    this.check();
  }

  check(): void {
    const t = this.now();
    for (const b of this.beats) {
      const last = this.last.get(b.name) ?? this.started;
      const late = t - last - b.every;
      const key = `heartbeat:${b.name}`;
      if (late > b.grace) {
        this.sink.observe({ key, ok: false, severity: b.severity, failuresBeforeAlert: 1,
          title: `${b.name} has gone quiet`, detail: `No check-in for ${formatDuration(t - last)} (expected every ${formatDuration(b.every)})`, value: 'missed' });
      } else if (this.last.has(b.name)) {
        this.sink.observe({ key, ok: true, title: `${b.name} checked in again`, value: `${formatDuration(t - last)} ago` });
      }
    }
  }
}

export function startIngest(opts: { port: number; host: string; token: string }, sink: Sink, beats: Heartbeats): Server {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (code: number, obj: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (url.pathname === '/health') return send(200, { ok: true });

    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';
    if (!safeEq(token, opts.token)) return send(401, { ok: false, error: 'bad token' });

    const hb = /^\/heartbeat\/([\w.-]+)$/.exec(url.pathname);
    if (hb) {
      if (!beats.has(hb[1]!)) return send(404, { ok: false, error: 'unknown heartbeat, add it to willow.yaml' });
      beats.beat(hb[1]!);
      return send(200, { ok: true });
    }

    if (url.pathname === '/ingest' && req.method === 'POST') {
      let parsed;
      try { parsed = body.safeParse(JSON.parse(await readBody(req))); } catch { return send(400, { ok: false, error: 'invalid JSON' }); }
      if (!parsed.success) return send(400, { ok: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      handleIngest(parsed.data, sink);
      return send(202, { ok: true });
    }
    send(404, { ok: false, error: 'not found' });
  });
  server.listen(opts.port, opts.host);
  return server;
}
