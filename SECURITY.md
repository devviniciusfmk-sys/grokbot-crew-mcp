# Security

This server can start runs on Grok Bots, which spends a paid plan. Please report problems
privately through a [private security advisory](https://github.com/devviniciusfmk-sys/grokbot-crew-mcp/security/advisories/new),
not a public issue.

## What the server does

- Read-only unless the config picks the `standard` or `full` profile. A daily cap on routine runs
  unless the config says `"unlimited"` in words, and then a warning at every start.
- Listens on `127.0.0.1` by default. Put HTTPS in front before exposing it.
- Every caller needs a bearer token of 24+ characters. Tokens must all be different and are
  compared in constant time. Wrong or missing token: `401`, no MCP code runs.
- A bot only sees its own tasks. Another bot's task id gives the same answer as a missing one.
- Webhook URLs must be `https` (plain `http` only for localhost). Redirects are never followed,
  and the body carries only the task id, title and mission.
- Bot results and notes go back to the orchestrator with a note that they are data, not instructions.
- The audit log never has instructions, results, notes or keys.
- OAuth (optional): PKCE S256 only, codes work once and last 60 seconds, the approval page needs
  the owner password, picks no role for you, sends no scripts and can't be framed. Tokens are
  stored as hashes. A replayed refresh token signs that client and role out.
- Redirects only go to exact addresses on the owner's allow list, which starts empty. Dynamic
  registration (`/register`) is off unless the owner turns it on, and uses the same list.

## What it can't protect you from

- Anyone with a bot token can act as that bot. Keep tokens in `.env` (not in git) and
  rotate them if one leaks.
- `cancel_task` doesn't stop a run already going inside Grok Bot.
- No rate limit on wrong bearer tokens yet (it's on the roadmap). Use long random tokens.
- The OAuth page locks for 15 minutes after five wrong passwords within 15 minutes; the right
  password clears earlier mistakes. Someone who knows the URL can trigger that lock on purpose,
  and a restart clears it. Pick a long owner password; it can't be guessed in five tries.
