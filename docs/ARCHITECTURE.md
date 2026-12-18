# Architecture

## The pieces

```mermaid
flowchart LR
    O["Orchestrator<br/>Claude Code / any MCP client"] -- "MCP over HTTPS<br/>admin token" --> H
    G["Grok Bot<br/>(xAI cloud)"] -- "MCP over HTTPS<br/>bot token" --> H
    subgraph S["grokbot-crew-mcp (one Node process)"]
      H["/mcp<br/>auth by bearer token"] --> F["server factory<br/>tools for this caller only"]
      F --> T["admin tools / bot tools"]
      T --> DB[("SQLite<br/>tasks + notes")]
      T --> W["webhook client"]
    end
    W -- "POST + Bearer key" --> R["Grok Bot<br/>routine webhook"]
    R -. "starts a run" .-> G
```

| File                       | Job                                                                 |
| -------------------------- | ------------------------------------------------------------------- |
| `src/index.ts`             | Reads config, opens the store, starts HTTP                          |
| `src/config.ts`            | Env vars to a typed config. Refuses weak or repeated tokens         |
| `src/auth.ts`              | Bearer token to "admin" or "bot X", constant-time compare           |
| `src/http.ts`              | `node:http` front door: `/healthz`, 401s, `/mcp` to the SDK handler |
| `src/server.ts`            | Builds an `McpServer` per request with the caller's tools           |
| `src/tools/admin-tools.ts` | Orchestrator tools. Writes only with the dispatch flag              |
| `src/tools/bot-tools.ts`   | Bot tools, always scoped to the calling bot                         |
| `src/store.ts`             | `node:sqlite` tables `tasks` and `notes`                            |
| `src/webhook.ts`           | POST to a routine webhook, short errors without the key             |
| `src/audit.ts`             | One JSON line per change on stderr                                  |
| `src/oauth/server.ts`      | Optional OAuth 2.1: metadata, `/register`, `/authorize`, `/token`   |
| `src/oauth/store.ts`       | OAuth clients and token hashes, refresh rotation                    |
| `src/oauth/page.ts`        | The approval page (plain HTML, no scripts)                          |
| `src/oauth-cli.ts`         | `list` and `revoke` for the owner                                   |

## Task life

```mermaid
stateDiagram-v2
    [*] --> queued: dispatch_task
    queued --> dispatched: webhook 200
    queued --> queued: webhook failed (retry with same clientKey)
    queued --> in_progress: report_progress (pull)
    dispatched --> in_progress: report_progress
    in_progress --> done: complete_task
    in_progress --> failed: complete_task
    dispatched --> done: complete_task
    queued --> cancelled: cancel_task
    dispatched --> cancelled: cancel_task
    in_progress --> cancelled: cancel_task
```

`done`, `failed` and `cancelled` are final. A bot that calls after a cancel gets
"cancelled, stop working on it".

## Data flow of one dispatch

1. Orchestrator calls `dispatch_task` with the admin token.
2. The server finds the task by `clientKey`, or creates it as `queued`.
3. In **one transaction** it checks the task and books an attempt: a closed task, one already
   sent, one being sent right now, or one with an uncertain last send is refused; then the
   global and per-bot daily limits. The attempt is saved with `delivery = sending`.
4. Only then it POSTs `{task_id, title, mission, role, how_to_answer}` to the bot's routine webhook
   with `Authorization: Bearer <key>`. No instructions in the body, and redirects are refused.
5. The answer sets `delivery`:
   - `200`: `sent`, the task moves to `dispatched`;
   - any other status or a redirect: `failed`, the task stays `queued`, a retry is fine;
   - a timeout or a cut connection: `uncertain`. A retry needs `confirmResend: true`.
6. The bot's routine reads the id, calls `get_task` for the instructions, then reports and finishes.

If the bot is very fast and finishes before step 5 ends, the store keeps `done`
(the update only moves `queued` to `dispatched`).

## Why one process for both sides

The bots run in xAI's cloud and the orchestrator runs on my machine, so they can't share
a local file. One HTTP server with one database, reachable by both, keeps it simple.
Roles come from the token, not from different ports.

The one exception is stdio (`--stdio`), for an orchestrator on the same machine. That process
only registers admin tools and trusts whoever started it, so it needs no token. It opens the
same SQLite file as the HTTP server (WAL mode, busy timeout), so a task dispatched over stdio
is the same row the bot later reads over HTTP, and both count toward the same daily limit.

## OAuth sign-in

Optional. With it on, a client without a token gets a `401` that points to
`/.well-known/oauth-protected-resource/mcp` (RFC 9728). From there it finds the
authorization server metadata (RFC 8414) and runs the authorization code flow with PKCE:

```mermaid
sequenceDiagram
    autonumber
    participant G as Grok Bot
    participant B as grokbot-crew-mcp
    participant V as Owner (browser)

    G->>B: /authorize (client id, PKCE challenge, redirect)
    B->>V: approval page: role + owner password
    V->>B: approve as "bot vagas"
    B->>G: redirect with a one-time code (5 min)
    G->>B: /token (code + PKCE verifier)
    B-->>G: access token (1 h) + refresh token (30 days)
    G->>B: /mcp with the access token, only the bot tools
```

The token maps to a role, `admin` or `bot:<name>`, chosen on the approval page. From there it
is the same as a static token: the same tools, the same rule that a bot only sees its own tasks.
The database keeps SHA-256 hashes only. Refresh tokens work once; if an old one comes back,
that client and role lose every token. Pending approvals (at most 200, 10 minutes) and codes (5 minutes) are kept in the
database as hashes, so a restart between opening the approval page and approving, or between
approving and the token exchange, doesn't lose the sign-in. The password lock lives in memory,
so a restart clears it. A form with an unknown or expired request is logged
(`oauth_request_unknown`, `oauth_request_expired`) so a failed sign-in can be explained. Once
the cleanup has removed an expired request, it can't be told apart from an unknown one, so that
page says it may have expired and asks to start again from Grok Bot. An
approved request stays until it expires, so a second submit shows "Already approved" and gives no
new code. Every refused `/token` call is logged as `oauth_token_refused` with a reason, the
client id only when it is a known client (else `unknown`) and the grant type only when it is one
we support (else `other`), so a caller can't write its own text into the log. The fixed
client is public: PKCE protects its code, so a Basic header with an empty secret, or a secret
typed by mistake in the connector form, doesn't block it. Codes last 5 minutes.

The redirect must be on the owner's exact allow list, also for errors: a request with an
address off the list gets a 400 page, never a 302. `/register` is off unless the owner opens it.

## Setup page

Only with OAuth on, because it uses the same owner password. `/setup` asks for the password,
then shows every bot and a form to add or change one.

```mermaid
flowchart LR
    O[Owner browser] -- password --> G[OwnerGate<br/>5 tries / 15 min]
    G -- session cookie + CSRF token --> S[SetupServer]
    S -- save / remove --> R[(page_bots table<br/>key sealed with AES-256-GCM)]
    S -- same object --> C[config.bots in memory]
    C --> D[dispatch_task, OAuth roles, list_bots]
```

- A saved bot goes into `config.bots` right away, so dispatch, `list_bots` and the roles on the
  approval page see it without a restart. On start, the saved bots are loaded again. A name that
  is in `.env` wins and the page bot is skipped (logged as `setup_bot_skipped`).
- Page bots have no static token. They connect with "Sign in" and the role `bot:<name>`.
  Removing a bot deletes the OAuth tokens of that role and drops its codes not yet exchanged, so
  a new bot with the same name starts with no sign-ins. On start, tokens whose role no longer
  exists (a bot removed while the server was off) are deleted too (`oauth_unknown_roles_revoked`).
- The webhook key is sealed with AES-256-GCM. The key for that comes from the owner password with
  scrypt and a random salt kept in `page_meta`. The bot name and the webhook URL are the GCM
  associated data, so a key moved to another bot or address in the database can't be opened.
  Saving a bot with an empty key keeps the old key only when the URL is exactly the same. If the
  owner password changes, old keys can't be read: the bot only pulls and the page asks to save it
  again with its key. The same happens to a key sealed by an early test build of this page that
  did not bind it to the bot and URL: it never opens, so it can't be sent anywhere.
- The sign-in form carries a one-time value that must match a cookie set with the page (10
  minutes, used once). After sign-in, the session lives in memory for 30 minutes, the same as its
  cookie (`HttpOnly`, `SameSite=Strict`, `Path=/setup`, `Secure` on https). Every form carries a
  CSRF token, and a POST with an `Origin` other than the public URL, `null` included, is refused.
  The pages send `Referrer-Policy: same-origin`, so the browser sends the real origin. The page
  never shows a key or the full webhook URL, only its host, not even back in a form with an error.
- The approval page and the setup page share one `OwnerGate`, so wrong passwords count together.
- The daily limit can be changed on the page too. It is saved in `page_meta` and wins over `.env`
  and the config file on start, because it is the newest choice. `dispatch_task` reads the limit on
  each call, so the change applies at once. "unlimited" needs a confirmation box; "Use N again"
  deletes the saved value and goes back to the `.env` or file value.
