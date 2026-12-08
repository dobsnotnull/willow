import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { parseDuration } from './duration.js';

const dur = z.union([z.string(), z.number()]).transform((v, ctx) => {
  try { return parseDuration(v); } catch (e) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
    return z.NEVER;
  }
});
const severity = z.enum(['info', 'warning', 'critical']);

const httpCheck = z.object({
  name: z.string(),
  url: z.string().url(),
  method: z.string().default('GET'),
  every: dur.default('60s'),
  timeout: dur.default('10s'),
  expectStatus: z.union([z.number(), z.array(z.number())]).optional(), // default: any 2xx/3xx
  contains: z.string().optional(),
  slowMs: z.number().optional(),
  sslWarnDays: z.number().default(14),
  headers: z.record(z.string()).default({}),
  body: z.string().optional(),
  failuresBeforeAlert: z.number().int().min(1).optional(),
});

const threshold = z.object({ warn: z.number(), crit: z.number() });

const vitals = z.object({
  every: dur.default('30s'),
  cpu: threshold.extend({ for: dur.default('5m') }).default({ warn: 85, crit: 95, for: '5m' }),
  memory: threshold.extend({ forecastHours: z.number().default(6) }).default({ warn: 85, crit: 95, forecastHours: 6 }),
  swap: threshold.optional(),
  disks: z.array(threshold.extend({ path: z.string(), forecastHours: z.number().default(24) }))
    .default([{ path: '/', warn: 80, crit: 90, forecastHours: 24 }]),
  load: z.object({ warnPerCore: z.number().default(1.5), critPerCore: z.number().default(3) }).optional(),
  processes: z.array(z.object({ name: z.string(), match: z.string(), min: z.number().int().default(1) })).default([]),
  systemd: z.array(z.union([z.string(), z.object({ unit: z.string(), user: z.boolean().default(false) })])).default([]),
});

const pattern = z.object({ match: z.string(), severity: severity.default('warning'), flags: z.string().default('i') });

const logSource = z.object({
  name: z.string(),
  file: z.string().optional(),
  journal: z.string().optional(),       // systemd unit
  journalUser: z.boolean().default(false),
  docker: z.string().optional(),        // container name
  patterns: z.array(pattern).optional(),
  ignore: z.array(z.string()).default([]),
  spike: z.object({ count: z.number().int(), within: dur }).optional(),
  cooldown: dur.optional(),
}).refine((l) => [l.file, l.journal, l.docker].filter(Boolean).length === 1, {
  message: 'each log source needs exactly one of file / journal / docker',
});

const heartbeat = z.object({ name: z.string(), every: dur, grace: dur.default('5m'), severity: severity.default('critical') });

export const configSchema = z.object({
  host: z.string().optional(),
  telegram: z.object({
    token: z.string().optional(),
    chatIds: z.array(z.union([z.number(), z.string()])).default([]),
    commands: z.boolean().default(true),
  }).default({}),
  hub: z.object({ url: z.string().url(), token: z.string() }).optional(),
  alerts: z.object({
    failuresBeforeAlert: z.number().int().min(1).default(2),
    remindEvery: dur.default('2h'),
    cooldown: dur.default('10m'),
    quietRecovery: z.boolean().default(false),
  }).default({}),
  http: z.array(httpCheck).default([]),
  vitals: vitals.optional(),
  logs: z.array(logSource).default([]),
  ingest: z.object({ port: z.number().int().default(3099), host: z.string().default('0.0.0.0'), token: z.string().min(16) }).optional(),
  heartbeats: z.array(heartbeat).default([]),
});

export type Config = z.infer<typeof configSchema>;
export type HttpCheckConfig = z.infer<typeof httpCheck>;
export type VitalsConfig = z.infer<typeof vitals>;
export type LogSourceConfig = z.infer<typeof logSource>;
export type HeartbeatConfig = z.infer<typeof heartbeat>;

/** Replace ${VAR} with environment values so secrets can stay in .env */
function expandEnv(text: string): string {
  return text.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, name: string) => process.env[name] ?? '');
}

export function parseConfig(yamlText: string): Config {
  const raw = parse(expandEnv(yamlText)) ?? {};
  const res = configSchema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid config:\n${msg}`);
  }
  const cfg = res.data;
  cfg.telegram.token ||= process.env.TELEGRAM_BOT_TOKEN;
  if (!cfg.telegram.chatIds.length && process.env.TELEGRAM_CHAT_IDS) {
    cfg.telegram.chatIds = process.env.TELEGRAM_CHAT_IDS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return cfg;
}

export function loadConfig(path: string): Config {
  return parseConfig(readFileSync(path, 'utf8'));
}
