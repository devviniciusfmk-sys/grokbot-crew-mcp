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
3. If it was already sent fine, it returns it and stops. No second run.
4. It checks the daily limit, then POSTs `{task_id, title, mission, instructions, how_to_answer}`
   to the bot's routine webhook with `Authorization: Bearer <key>`.
5. `200` marks the task `dispatched`. Anything else keeps it `queued` and returns the retry key.
6. The bot's routine reads the body, then uses the MCP tools to report and finish.

If the bot is very fast and finishes before step 5 ends, the store keeps `done`
(the update only moves `queued` to `dispatched`).

## Why one process for both sides

The bots run in xAI's cloud and the orchestrator runs on my machine, so they can't share
a local file. One HTTP server with one database, reachable by both, keeps it simple.
Roles come from the token, not from different ports.
