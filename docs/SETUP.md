# Setup with a real Grok Bot

This is the path I'm following. The parts inside Grok Bot come from xAI's docs
([routine triggers](https://docs.grok.com/grok-bot/routine-triggers),
[MCP support](https://docs.grok.com/grok-bot/mcp)). The screens may change.

## 1. Run the server behind HTTPS

On the VPS:

```bash
git clone https://github.com/devviniciusfmk-sys/grokbot-crew-mcp.git && cd grokbot-crew-mcp
npm ci && npm run build
cp .env.example .env    # one token per bot and one admin token: openssl rand -hex 32
node --env-file=.env dist/index.js
```

Caddy in front (gets the certificate by itself):

```
crew.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Check: `curl https://crew.example.com/healthz` answers `{"ok":true,...}`.

## 2. Give each bot the MCP server

In Grok Bot, add a custom MCP connector:

- URL: `https://crew.example.com/mcp` (Streamable HTTP)
- Header: `Authorization: Bearer <that bot's token>`

## 3. Make a routine with a webhook trigger

Ask the bot for a routine with a **Webhook** trigger. Its instruction can be:

> A task arrived from my orchestrator. Read task_id from the request body. Call get_task
> with it, do the work, use report_progress at big steps and finish with complete_task.

Copy the webhook URL and key into `.env`:

```
GROKBOT_CREW_BOT_VAGAS_WEBHOOK_URL=...
GROKBOT_CREW_BOT_VAGAS_WEBHOOK_KEY=...
```

No webhook? Make a schedule routine that calls `my_tasks` instead. The bot pulls.

## 4. Connect the orchestrator

```bash
claude mcp add --transport http grokbot-crew https://crew.example.com/mcp \
  --header "Authorization: Bearer $GROKBOT_CREW_ADMIN_TOKEN"
```

Start read-only. Ask "list my bots". When that works, copy one of the files in `examples/`
to `grokbot-crew.config.json` and restart. See [CONFIGURATION.md](CONFIGURATION.md).
