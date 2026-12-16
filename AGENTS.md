# AGENTS.md

Rules for every AI agent working in this repository (Claude, Codex, Grok or others).
Read this before you change anything.

## Project

- What it is: MCP task board (TypeScript, Streamable HTTP) for Grok Bot agents. Read-only by default.
- Run: `npm run build && node --env-file=.env dist/index.js` (or `npm run demo`, no Grok account needed)
- Test: `npm test`
- Lint/format: `npm run lint && npm run typecheck`

## How we work

1. Work from an issue. One issue → one branch → one small pull request.
2. The model that writes the code never reviews it. Review comes from a model of another company.
3. A PR merges only with CI green and approval from Vinicius.
4. Commits: small, plain English, real time ("add job filters", "fix pagination bug"). Never fake dates. Never one giant commit.

## Documentation rules (always)

- Keep README, docs/ARCHITECTURE.md and docs/DECISIONS.md true to the code. If you change behavior, update the doc in the same PR.
- Write like a person: first person, short sentences, no marketing words ("revolutionary", "production-grade", "blazing fast", "seamless").
- No number you cannot prove from this repo (users, leads, events per day, % coverage).
- Screenshots: only real ones from the running app, in docs/screenshots/. Never generated images.
- Every new decision goes to docs/DECISIONS.md with context, decision and cost.
- The "How I built it" section lists only what really happened. Vinicius' decisions come from DECISIONS.md, never invented.
- Roadmap lists only things that do not exist yet. Never describe a planned feature as done.

## Code rules

- Clear names, small functions, comments only where they help.
- No dead code, no commented-out code, no secrets. Config goes in `.env` (never committed); `.env.example` lists the keys.
- Tests cover the main path and the obvious errors.

## Before you say "done"

- [ ] `scripts/check_docs.sh` passes
- [ ] Tests and lint pass
- [ ] Clean clone runs with the README command
- [ ] Screenshot matches the current app

## Rules specific to this repo

- Admin write tools live only in `registerAdminWriteTools`. Read tools must have `readOnlyHint: true`.
- A bot tool must never return or change another bot's task. Add a test when you add a bot tool.
- Never log or return a token, webhook key, task instructions, notes or results in the audit log.
- Grok Bot features must come from xAI's docs (docs.grok.com). No private or undocumented endpoints.
