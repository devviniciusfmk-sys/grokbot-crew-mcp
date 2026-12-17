# Changelog

## 0.4.0 - 2026-12-17

- `role` on a task (`dispatch_task`, `dispatch_many`): lower case letters, digits and dashes, up to 40.
  It goes in the routine webhook body and shows in `get_task` and `my_tasks`, so one bot and one
  routine can do several jobs. Old databases get the column on start.
- Setup page at `/setup` (only with OAuth on): sign in with the owner password and add, change or
  remove bots in the browser, no `.env` edit and no restart. The webhook key is saved encrypted
  (AES-256-GCM, key from the owner password). Bots from `.env` show there but stay read-only.
- Daily limit on the setup page: shows sends used today, takes a number or `"unlimited"` (only with
  a confirmation box), applies at once and is kept in the database. It wins over `.env` and the
  config file; "Use N again" goes back to their value.
- Setup page hardening after the Codex review: `Referrer-Policy: same-origin` (with `no-referrer`
  browsers sent `Origin: null` and the real form got a 403), a one-time value on the sign-in form,
  sessions end 30 minutes after sign-in like their cookie, a saved webhook key only opens for the
  same bot and URL (GCM associated data) and a changed URL needs its key again, webhook URLs with
  a user or password are refused, and removing a bot revokes its OAuth tokens and codes. On start,
  tokens of bots that no longer exist are deleted.
- A webhook key that can't be opened (owner password changed, or saved by an early test build of
  the page) is never sent: the bot only pulls until the owner saves its URL and key again.
- `npm run check:browser` and a CI job that clicks through the setup page in a real Chrome.
- With OAuth on, `GROKBOT_CREW_BOTS` may be empty: every bot can come from the setup page.
- The approval page and the setup page share one password lock (5 wrong tries, 15 minutes).

## 0.3.0 - 2026-12-16

- Optional OAuth 2.1 sign-in, so Grok Bot can connect without a pasted token: resource and
  authorization server metadata, dynamic client registration, an approval page with role choice
  and owner password, PKCE S256, rotating refresh tokens.
- Fixed public client id `grokbot-crew` for clients that ask for a client id in a form.
- Redirects only to exact addresses on `GROKBOT_CREW_OAUTH_REDIRECT_ALLOW` (empty by default).
  `/register` only with `GROKBOT_CREW_OAUTH_ALLOW_DCR=1`.
- `oauth-cli.js list` and `revoke` to see and end sign-ins.
- Static bearer tokens still work.

## 0.2.0 - 2026-12-16

- Config file `grokbot-crew.config.json`: profiles `readonly`, `standard`, `full`; daily limit as a
  number or `"unlimited"`; per-tool and per-bot switches; per-bot limits. Env overrides.
- New tool `dispatch_many`: same task to several bots in parallel.
- `examples/controlled.config.json` and `examples/unrestricted.config.json`.
- `GROKBOT_CREW_ALLOW_DISPATCH` still works and means profile `standard`.

Fixes from the M-016 review (Grok QA, Codex, Grok human-style review):

- The daily limit could be passed by parallel calls (limit 2 gave 3 webhook calls), and the same
  `clientKey` in parallel could send twice. Attempts are now booked in one transaction first.
- A timeout is now "uncertain": no automatic resend, `confirmResend: true` to send anyway.
- A cancelled or finished task is never sent again.
- The webhook body no longer carries the instructions, and redirects are refused.
- `dispatch_task` answers with a short summary instead of the whole task.
- Logs keep error names only, never error text from outside.
- A bad `GROKBOT_CREW_DAILY_LIMIT` or `GROKBOT_CREW_PORT` stops startup instead of falling back.
- Old 0.1.0 databases get the new column on start.

## 0.1.0 - 2026-12-16

- First release: task board over MCP (Streamable HTTP) for Grok Bots.
- Orchestrator tools: `list_bots`, `list_tasks`, `get_task`, `wait_for_task`;
  `dispatch_task` and `cancel_task` behind `GROKBOT_CREW_ALLOW_DISPATCH`.
- Bot tools: `my_tasks`, `get_task`, `report_progress`, `complete_task`.
- Routine webhook dispatch with retry key and daily cap.
- Local demo with a simulated bot, 39 tests, CI on Linux, macOS and Windows.
