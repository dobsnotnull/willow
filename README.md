# Willow 🌳

A Telegram bot that watches your stuff and tells you when something is **down**, **failing**, or **about to fail**.

One small Node process. No database, no dashboard to host, no account to make.

## What it watches

| | |
|---|---|
| **Websites & APIs** | Down, wrong status code, wrong page content, slow answers, SSL certificate about to expire |
| **Server vitals** | CPU, memory, swap, disk, load, processes that died, systemd services that stopped |
| **Early warnings** | Disk filling up ("full in about 5h"), memory that keeps climbing (leaks) |
| **Logs** | Files (`tail -F` style, survives rotation), journald units, docker containers. Errors, crashes, error spikes |
| **Your apps** | `POST /ingest` from any app to report errors, plus heartbeats for cron jobs (alerts when a job goes quiet) |

## What alerts look like

```
🔴 api is DOWN
http://localhost:3000/health
ECONNREFUSED
#1 http:api                       [✋ Ack] [🔕 Mute 1h] [🔕 24h]

🟠 Disk / will be full in about 5h
Now 84%, 6.2 GB free, and filling up fast.

✅ api is back up
Was down for 4m
```

Willow waits for 2 failures in a row before alerting (no 3am alerts for a single blip), reminds you every 2h until you ack, tells you when things get worse, and says when they recover.

## Quick start

```bash
git clone https://github.com/dobsnotnull/willow && cd willow
npm install && npm run build
cp .env.example .env               # put your bot token from @BotFather here
cp willow.example.yaml willow.yaml # pick what to watch
npm start
```

Send `/chatid` to your bot, put the number in `TELEGRAM_CHAT_IDS`, restart. Done.

Keep it running with systemd:

```bash
cp willow.service ~/.config/systemd/user/
systemctl --user enable --now willow
loginctl enable-linger $USER   # keep running after logout
```

## Bot commands

| | |
|---|---|
| `/status` | Everything being watched, with current values |
| `/problems` | Only what's failing |
| `/ack 3` | Stop reminders for #3 until it recovers |
| `/mute 3 2h` | Silence #3. Also `/mute http:* 30m` or `/mute all 1h` |
| `/unmute` | Clear mutes |
| `/test` | Send a test alert |

## Report errors from your app

```bash
curl -X POST http://your-server:3099/ingest \
  -H "Authorization: Bearer $WILLOW_INGEST_TOKEN" -H 'content-type: application/json' \
  -d '{"source":"shop","title":"Payment webhook failed","severity":"critical","detail":"order 1234"}'
```

```js
// Node
await fetch('http://your-server:3099/ingest', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.WILLOW_INGEST_TOKEN}` },
  body: JSON.stringify({ source: 'shop', title: err.message, detail: err.stack, severity: 'critical' }),
});
```

Fields: `title` (required), `severity` (`info` / `warning` / `critical`), `detail`, `source`, `key`.
Add `"ok": false` / `"ok": true` with a `key` to report a state that goes down and comes back up instead of a one-off event.

**Heartbeats:** add `heartbeats: [{ name: backup, every: 24h }]` and have your job call
`curl http://your-server:3099/heartbeat/backup?token=...` when it finishes. If it stops calling, you hear about it.

## Many servers, one bot

Run Willow on every server. On the extra ones, replace `telegram:` with:

```yaml
hub:
  url: http://main-server:3099
  token: ${WILLOW_INGEST_TOKEN}
```

They forward their alerts to the main Willow, which sends them to Telegram with the server name attached.

## Config reference

See [`willow.example.yaml`](willow.example.yaml), every option is there with a comment. `${VAR}` pulls values from `.env`.

## Development

```bash
npm run dev     # watch mode
npm test        # vitest
```

## License

MIT
