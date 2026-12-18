# Decisions

## D-001 Board both sides call, not a Grok client

- **Context:** xAI's docs say Grok Bot has routine webhooks (in) and custom MCP servers
  (out), but no API to send a message to a bot or read its chat.
- **Decision:** a task board. The webhook only says "there is work"; the bot reads and
  answers through MCP tools on my server.
- **Cost:** the orchestrator can't see the bot's chat, only what the bot reports.
  `cancel_task` can't stop a run that already started inside Grok.

## D-002 Documented routes only

- **Context:** community servers reach Grok Bot through private endpoints of the app.
- **Decision:** stay on documented features (webhook + MCP).
- **Cost:** fewer powers (no create bot, no transcripts). In exchange, nothing breaks when
  the app changes, and I don't risk my account.

## D-003 Read-only by default, plus a daily cap (switches now in D-007)

- **Context:** every dispatch spends my Grok plan. A model in a loop could start many runs.
- **Decision:** `dispatch_task` and `cancel_task` only exist with
  `GROKBOT_CREW_ALLOW_DISPATCH=1`, and there is `GROKBOT_CREW_DAILY_LIMIT` (20).
  Failed webhook calls count too, because they may have reached xAI.
- **Cost:** one more setting to turn on.

## D-004 Tools chosen per caller, per request

- **Context:** bots and the orchestrator hit the same URL.
- **Decision:** the token decides the role, and the SDK's `createMcpHandler` builds a new
  `McpServer` per request with only that role's tools. A model can't call a tool it never sees.
- **Cost:** a server object per request. Cheap for this traffic.

## D-005 Built-in node:sqlite

- **Context:** I need a small store that survives restarts and is safe with concurrent calls.
- **Decision:** `node:sqlite` (built into Node 22.13+), WAL mode. No native addon to compile.
- **Cost:** Node prints an "experimental" warning on 22. Minimum Node is 22.13 instead of 20.

## D-006 Own node:http adapter

- **Context:** the official `@modelcontextprotocol/node` adapter on npm is still on 2.1,
  behind the 2.5 server package.
- **Decision:** a 30-line adapter in `src/http.ts` from Node's request to a web `Request`.
- **Cost:** code I maintain. I'll switch when the adapter catches up.

## D-007 Rules in a config file, secrets in env

- **Context:** I want full control over my own bots, but people who use the repo need safe limits.
  One env switch (`ALLOW_DISPATCH`) was not enough to say both.
- **Decision:** `grokbot-crew.config.json` with three profiles, a daily limit that can be
  `"unlimited"`, per-tool and per-bot switches. Validated with Zod at startup. Env still wins, so
  one machine can differ. Secrets never go in the file.
- **Cost:** two places to look. The README and docs/CONFIGURATION.md say which goes where.

## D-008 "unlimited" is never a default

- **Context:** no cap means a looping model can spend the whole plan.
- **Decision:** the full profile keeps the limit of 20 unless the file or env says `"unlimited"`
  in words, and then every start prints a warning.
- **Cost:** one more line to write for the unrestricted mode.

## D-009 Book the attempt before the webhook call

- **Context:** the M-016 review found that checking the limit and then awaiting the webhook let
  parallel calls slip through: limit 2 gave 3 calls, and the same key in parallel sent twice.
- **Decision:** an `attempts` table and a `delivery` state. Checks and the booking happen in one
  `BEGIN IMMEDIATE` transaction before any network call. Every attempt counts.
- **Cost:** a failed try uses a slot of the day, even if Grok never saw it.

## D-010 Uncertain sends wait for a person

- **Context:** after a timeout we can't know if Grok started the run. Sending again could run it twice.
- **Decision:** mark it `uncertain` and refuse a retry until the caller checks the task or sends
  `confirmResend: true`.
- **Cost:** one more step after a timeout.

## D-011 Only the task id in the webhook

- **Context:** the webhook URL is a secret, but a redirect could still send the body somewhere else.
- **Decision:** the body has id, title and mission only, and redirects are refused. The bot reads
  the instructions with `get_task` and its own token.
- **Cost:** the bot needs the MCP connector set up. It needs it anyway to answer.

## D-012 OAuth sign-in, with the owner password on the approval page

- **Context:** when I added the URL in Grok Bot, it showed an "OAuth credentials required"
  form and no place for a header. xAI's docs list OAuth 2.1 with PKCE as supported. I also did
  not want to copy bot tokens by hand.
- **Decision:** an optional OAuth 2.1 server inside the same process: discovery metadata,
  dynamic registration, an approval page where I pick the role and type an owner password,
  PKCE S256 only, one-hour access tokens, refresh tokens that rotate. Static tokens stay.
- **Cost:** more security code to keep right, with its own tests. One owner password guards every
  sign-in, and five wrong tries lock the page for 15 minutes, which an attacker could also do.

## D-013 A fixed public client id, and an exact redirect allow list

- **Context:** Grok's form asks for a client id instead of registering by itself. The first
  version accepted any https redirect for that client. The Codex review showed the problem:
  someone makes their own PKCE pair, sends me a real approval link with their redirect, I
  approve, and the code goes to them. The password doesn't help, because I'm the one typing it.
- **Decision:** a fixed public client (`grokbot-crew` by default, no secret, PKCE), plus an exact
  allow list of redirect URIs that starts empty. Nothing is ever redirected to an address off the
  list, not even an error. The first refused try shows the address so I can add it after checking.
  `/register` is off by default.
- **Cost:** the first connection fails once, and I restart the server after adding Grok's address.

## D-014 A role on the task, so one bot can do several jobs

- **Context:** each bot needs its own routine and its own webhook key. For three research jobs
  that meant three routines, three keys and three terminal steps, which a non-technical user
  can't be asked to repeat.
- **Decision:** `dispatch_task` takes an optional `role` (`cacador`, `mecanico`, ...). It goes in
  the webhook body and in what the bot reads with `get_task`. One bot, one routine, one key; the
  routine reads the role and acts as that job. The instructions still travel only through
  `get_task`.
- **Cost:** the role is plain text the bot has to follow, not something the server enforces.
  A page to add bots without editing `.env` is still missing, and is the next step.

## D-015 Add bots on a page, not only in .env

- **Context:** adding a bot meant editing `.env`, restarting the service and running terminal
  commands. In my first real setup on the VPS that took many steps, and keys were easy to paste in the
  wrong place. A non-technical user can't do it.
- **Decision:** a `/setup` page behind the owner password, only when OAuth is on. It adds,
  changes and removes bots and applies the change at once. The bots live in the same SQLite file,
  with the webhook key sealed by a key made from the owner password. Page bots sign in with
  OAuth, so there is no bot token to copy. Bots in `.env` stay read-only on the page and win on a
  name clash, so the page can't take over a bot set up by hand.
- **Cost:** the owner password now also protects the webhook keys, so changing it means saving
  each page bot again with its key. Sessions live in memory: a restart signs the owner out.
  Per-bot daily limits are still only in the config file, for `.env` bots.
- **After review (Codex):** four fixes before merge. The real form got a 403 because
  `no-referrer` made browsers send `Origin: null`; a saved key could follow a changed URL;
  removing a bot left its OAuth tokens for a new bot with the same name; the sign-in form had no
  CSRF value. All fixed with tests, plus a real-browser check in CI, since the unit tests could
  not see the first bug.

## D-016 The daily limit can be changed on the setup page, and the page wins

- **Context:** the daily limit (20 by default, 3 on my server) is our own guard on Grok plan usage,
  not a limit from Grok. Changing it meant editing `.env` and restarting.
- **Decision:** the setup page shows the sends used today and saves a new limit at once. A saved
  value wins over `.env` and the config file, because it is the newest choice of the owner.
  "unlimited" needs a confirmation box. A button goes back to the `.env` or file value.
- **Cost:** two places can set the limit, so the page says where the current value comes from.
  Someone who edits `.env` later won't see the change until they reset it on the page.

## D-017 Pending sign-ins in the database, not in memory

- **Context:** the first real "Sign in" from Grok Bot failed twice with "This request expired".
  Pending approvals and codes lived in memory (ARCHITECTURE.md accepted that a restart means signing in
  again). On a day with several restarts (deploy, allow list change) that cost hit a real user,
  and the message didn't say why.
- **Decision:** keep pending approvals and codes in SQLite, as hashes, with the same limits (10
  minutes, 200 waiting, one use each). Tell "unknown request" apart from "expired"
  on the page and in the log. Add a test of the full flow with Grok Bot's real callback and a
  restart in the middle. While at it: log every refused `/token` call with a reason (only
  successes were logged, so the failed tries left no trace), let the public client in however it
  sends an empty or stray secret, show "Already approved" on a second submit, and give codes 5
  minutes instead of 60 seconds.
- **Cost:** a few more writes per sign-in. The password lock still lives in memory, so a restart
  still clears it.

## D-018 A stdio mode for the orchestrator only

- **Context:** Glama, the MCP registry, tests servers by starting them over stdio, and this
  server only spoke HTTP, so its check failed. Claude Desktop and other local clients also
  start servers over stdio.
- **Decision:** `--stdio` starts the orchestrator side over stdin/stdout. It has only admin
  tools, the same profiles and limits, and no token (the caller is the user who started the
  process). Bots stay on HTTP. Both modes can share one database file.
- **Cost:** the stdio process reads bots from the setup page once at start, so a bot added on
  the page later needs a restart there. Someone who can start the process on that machine gets
  admin tools, but they could already read `.env`.
