#!/usr/bin/env node
import 'dotenv/config';
import { hostname as osHostname } from 'node:os';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { AlertManager, type Notifier } from './alerts.js';
import { ConsoleNotifier } from './notify/console.js';
import { HubNotifier } from './notify/hub.js';
import { TelegramNotifier, setupCommands } from './notify/telegram.js';
import { runHttpCheck } from './checks/http.js';
import { VitalsMonitor } from './checks/vitals.js';
import { startLogSource } from './checks/logs.js';
import { Heartbeats, startIngest } from './ingest.js';

const configPath = process.argv[2] ?? process.env.WILLOW_CONFIG ?? 'willow.yaml';
if (!existsSync(configPath)) {
  console.error(`[willow] config not found: ${configPath}\nCopy willow.example.yaml to willow.yaml and edit it.`);
  process.exit(1);
}
const cfg = loadConfig(configPath);
const host = cfg.host ?? osHostname();

let notifier: Notifier;
let telegram: TelegramNotifier | undefined;
if (cfg.hub) {
  notifier = new HubNotifier(cfg.hub.url, cfg.hub.token, host);
  console.log(`[willow] agent mode: forwarding alerts to ${cfg.hub.url}`);
} else if (cfg.telegram.token && cfg.telegram.chatIds.length) {
  telegram = new TelegramNotifier(cfg.telegram.token, cfg.telegram.chatIds);
  notifier = telegram;
} else {
  if (cfg.telegram.token) console.warn('[willow] no chat ids yet: start the bot, send /chatid, put the id in TELEGRAM_CHAT_IDS');
  notifier = new ConsoleNotifier();
}

const alerts = new AlertManager(notifier, cfg.alerts);
const timers: NodeJS.Timeout[] = [];
const every = (ms: number, fn: () => unknown) => { void fn(); timers.push(setInterval(fn, ms)); };

for (const c of cfg.http) every(c.every, () => runHttpCheck(c, alerts).catch((e) => console.error(`[willow] http ${c.name}: ${e.message}`)));
if (cfg.vitals) { const v = new VitalsMonitor(cfg.vitals, alerts); every(cfg.vitals.every, () => v.run()); }
const logs = cfg.logs.map((l) => startLogSource(l, alerts));
const beats = new Heartbeats(cfg.heartbeats, alerts);
if (cfg.heartbeats.length) timers.push(setInterval(() => beats.check(), 30_000));
const server = cfg.ingest ? startIngest(cfg.ingest, alerts, beats) : undefined;
timers.push(setInterval(() => alerts.tick(), 15_000));

if (telegram && cfg.telegram.commands) {
  const tg = telegram;
  setupCommands(tg.bot, alerts, cfg.telegram.chatIds, host);
  void tg.bot.api.setMyCommands([
    { command: 'status', description: 'Everything Willow is watching' },
    { command: 'problems', description: 'Only what is failing' },
    { command: 'mutes', description: 'List mutes' },
    { command: 'unmute', description: 'Clear mutes' },
    { command: 'test', description: 'Send a test alert' },
    { command: 'help', description: 'How to use Willow' },
  ]).catch(() => {});
  void tg.bot.start({ drop_pending_updates: true, onStart: (me) => console.log(`[willow] @${me.username} listening`) });
} else if (cfg.telegram.token && !cfg.hub && !cfg.telegram.chatIds.length) {
  // Setup helper: let the user discover their chat id.
  const t = new TelegramNotifier(cfg.telegram.token, []);
  t.bot.command(['start', 'chatid'], (ctx) => ctx.reply(`Your chat id is ${ctx.chat.id}. Put it in TELEGRAM_CHAT_IDS and restart Willow.`));
  void t.bot.start();
}

console.log(`[willow] watching ${host}: ${cfg.http.length} urls, ${cfg.vitals ? 'vitals on' : 'vitals off'}, ${cfg.logs.length} logs, ${cfg.heartbeats.length} heartbeats${server ? `, ingest on :${cfg.ingest!.port}` : ''}`);

const shutdown = () => {
  timers.forEach(clearInterval);
  logs.forEach((l) => l.stop());
  server?.close();
  void telegram?.bot.stop();
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
