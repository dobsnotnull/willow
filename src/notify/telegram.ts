import { Bot, InlineKeyboard, type Context } from 'grammy';
import type { Alert, AlertManager, Notifier } from '../alerts.js';
import { formatAlert, esc } from './format.js';
import { formatDuration, parseDuration } from '../duration.js';

const ICON = { critical: '🔴', warning: '🟠', info: '🔵' } as const;

export class TelegramNotifier implements Notifier {
  readonly bot: Bot;
  constructor(token: string, private readonly chatIds: Array<string | number>) {
    this.bot = new Bot(token);
  }

  async send(a: Alert): Promise<void> {
    const kb = a.kind === 'recovered' ? undefined : a.kind === 'event'
      ? new InlineKeyboard().text('🔕 Mute 1h', `mute:${a.id}:3600`).text('🔕 Mute 24h', `mute:${a.id}:86400`)
      : new InlineKeyboard().text('✋ Ack', `ack:${a.id}`).text('🔕 Mute 1h', `mute:${a.id}:3600`).text('🔕 24h', `mute:${a.id}:86400`);
    await Promise.all(this.chatIds.map((id) =>
      this.bot.api.sendMessage(id, formatAlert(a), {
        parse_mode: 'HTML', reply_markup: kb,
        disable_notification: a.kind === 'recovered' || a.severity === 'info',
        link_preview_options: { is_disabled: true },
      })));
  }
}

const HELP = `<b>Willow</b> watches your servers and tells you when something breaks.

/status – everything Willow is watching
/problems – only what is failing right now
/ack 3 – stop reminders for alert #3 until it recovers
/mute 3 2h – silence alert #3 (or a key like <code>http:*</code>, or <code>all</code>)
/unmute 3 – or /unmute with nothing to clear every mute
/mutes – list mutes
/test – send a test alert
/chatid – show this chat's id`;

export function setupCommands(bot: Bot, alerts: AlertManager, chatIds: Array<string | number>, hostname: string): void {
  const allowed = new Set(chatIds.map(String));

  bot.command('chatid', (ctx) => ctx.reply(`This chat's id is <code>${ctx.chat.id}</code>`, { parse_mode: 'HTML' }));
  bot.use(async (ctx, next) => {
    if (ctx.chat && allowed.has(String(ctx.chat.id))) return next();
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Not allowed' });
  });

  bot.command(['start', 'help'], (ctx) => ctx.reply(HELP, { parse_mode: 'HTML' }));

  const status = (onlyProblems: boolean) => async (ctx: Context) => {
    const states = alerts.snapshot().filter((s) => !onlyProblems || !s.ok);
    if (!states.length) return ctx.reply(onlyProblems ? '✅ Nothing is failing.' : 'Nothing is being watched yet. Give it a minute after startup.');
    const failing = states.filter((s) => !s.ok).length;
    const lines = states.map((s) => {
      const icon = s.ok ? '✅' : s.alerted ? ICON[s.severity] : '⚪';
      const extra = !s.ok ? ` · ${formatDuration(Date.now() - s.since)}${s.acked ? ' · acked' : ''}${alerts.isMuted(s.key) ? ' · muted' : ''}` : '';
      const label = s.ok ? s.key : esc(s.title);
      return `${icon} <code>#${s.id}</code> ${s.ok ? esc(label) : label}${s.value ? ` — ${esc(s.value)}` : ''}${s.host && s.host !== hostname ? ` [${esc(s.host)}]` : ''}${extra}`;
    });
    const head = failing ? `<b>${failing} problem${failing > 1 ? 's' : ''}</b> on ${esc(hostname)}` : `<b>All good</b> on ${esc(hostname)}`;
    await ctx.reply([head, '', ...lines].join('\n').slice(0, 4000), { parse_mode: 'HTML' });
  };
  bot.command('status', status(false));
  bot.command('problems', status(true));

  bot.command('ack', async (ctx) => {
    const key = alerts.keyFor(ctx.match.trim());
    if (!key) return ctx.reply('Which one? Use the number from the alert, like /ack 3');
    await ctx.reply(alerts.ack(key) ? `✋ Acked #${ctx.match.trim()}. No more reminders until it recovers.` : 'That one is not failing.');
  });

  bot.command('mute', async (ctx) => {
    const [target, len = '1h'] = ctx.match.trim().split(/\s+/);
    if (!target) return ctx.reply('Usage: /mute 3 2h  ·  /mute http:* 30m  ·  /mute all 1h');
    let ms: number;
    try { ms = parseDuration(len); } catch { return ctx.reply('Bad duration. Try 30m, 2h or 1d.'); }
    const key = target === 'all' ? '*' : alerts.keyFor(target) ?? target;
    alerts.mute(key, ms);
    await ctx.reply(`🔕 Muted ${key === '*' ? 'everything' : key} for ${formatDuration(ms)}.`);
  });

  bot.command('unmute', async (ctx) => {
    const t = ctx.match.trim();
    if (!t) { alerts.unmute(); return ctx.reply('🔔 All mutes cleared.'); }
    const key = t === 'all' ? '*' : alerts.keyFor(t) ?? t;
    alerts.unmute(key);
    await ctx.reply(`🔔 Unmuted ${key}.`);
  });

  bot.command('mutes', async (ctx) => {
    const m = alerts.listMutes();
    await ctx.reply(m.length ? m.map((x) => `🔕 ${x.key === '*' ? 'everything' : x.key} — ${x.left} left`).join('\n') : 'Nothing is muted.');
  });

  bot.command('test', (ctx) => {
    alerts.event({ key: `test:${Date.now()}`, severity: 'warning', title: 'Test alert from Willow', detail: 'If you can read this, alerts work.', host: hostname });
    return ctx.reply('Sent.');
  });

  bot.callbackQuery(/^ack:(\d+)$/, async (ctx) => {
    const key = alerts.keyFor(ctx.match[1]!);
    const done = key ? alerts.ack(key) : false;
    await ctx.answerCallbackQuery({ text: done ? 'Acked. No more reminders until it recovers.' : 'Already recovered.' });
  });
  bot.callbackQuery(/^mute:(\d+):(\d+)$/, async (ctx) => {
    const key = alerts.keyFor(ctx.match[1]!);
    if (!key) return ctx.answerCallbackQuery({ text: 'Unknown alert' });
    const ms = Number(ctx.match[2]) * 1000;
    alerts.mute(key, ms);
    await ctx.answerCallbackQuery({ text: `Muted for ${formatDuration(ms)}` });
  });

  bot.catch((err) => console.error(`[willow] bot error: ${err.message}`));
}
