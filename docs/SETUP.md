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

In Grok Bot, add a custom MCP connector with the URL `https://crew.example.com/mcp`.
There are two ways to sign in.

### Option A: OAuth (no token to copy)

Add to `.env` and restart:

```
GROKBOT_CREW_PUBLIC_URL=https://crew.example.com
GROKBOT_CREW_OWNER_PASSWORD=<16+ characters, only you know it>
GROKBOT_CREW_OAUTH_REDIRECT_ALLOW=
```

The allow list starts empty on purpose, so the first try is refused. I don't know Grok's
callback address in advance, and accepting any address would let someone send me a real
approval link that returns the code to their own site. The refused page and the log
(`oauth_redirect_refused`) show the address Grok used, without the query. If it is really
Grok's, put that exact address in `GROKBOT_CREW_OAUTH_REDIRECT_ALLOW`, restart and connect again.

When I added the URL, Grok Bot showed a form called "OAuth credentials required". Fill it in like this:

| Field                  | Value                                |
| ---------------------- | ------------------------------------ |
| Client ID              | `grokbot-crew`                       |
| Client secret          | empty                                |
| Authorization endpoint | `https://crew.example.com/authorize` |
| Token endpoint         | `https://crew.example.com/token`     |
| Scopes                 | empty                                |
| Token auth method      | none (PKCE only)                     |

Then "Save & connect" opens this page. Pick the bot, type the owner password and approve:

![approval page](screenshots/oauth-approval.png)

The bot gets a token that lasts one hour and refreshes by itself. I never see or copy it.
Clients that register themselves (the official MCP SDK does) also need
`GROKBOT_CREW_OAUTH_ALLOW_DCR=1`, and their callback must be on the same allow list.

### Option B: a fixed token in a header

If your client lets you set headers: `Authorization: Bearer <that bot's token>`.

## 3. Make a routine with a webhook trigger

Ask the bot for a routine with a **Webhook** trigger. Its instruction can be:

> A task arrived from my orchestrator. Read task_id from the request body. Call get_task
> with it, do the work, use report_progress at big steps and finish with complete_task.

With OAuth on, open `https://crew.example.com/setup`, sign in with the owner password and add the
bot there with the webhook URL and key. It works at once, no restart. Without OAuth, copy the
webhook URL and key into `.env`:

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
