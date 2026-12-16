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
4. Only then it POSTs `{task_id, title, mission, how_to_answer}` to the bot's routine webhook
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
