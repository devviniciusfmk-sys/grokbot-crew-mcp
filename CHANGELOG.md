# Changelog

## Unreleased

- Config file `grokbot-crew.config.json`: profiles `readonly`, `standard`, `full`; daily limit as a
  number or `"unlimited"`; per-tool and per-bot switches; per-bot limits. Env overrides.
- New tool `dispatch_many`: same task to several bots in parallel.
- `examples/controlled.config.json` and `examples/unrestricted.config.json`.
- `GROKBOT_CREW_ALLOW_DISPATCH` still works and means profile `standard`.

## 0.1.0 - 2026-12-16

- First release: task board over MCP (Streamable HTTP) for Grok Bots.
- Orchestrator tools: `list_bots`, `list_tasks`, `get_task`, `wait_for_task`;
  `dispatch_task` and `cancel_task` behind `GROKBOT_CREW_ALLOW_DISPATCH`.
- Bot tools: `my_tasks`, `get_task`, `report_progress`, `complete_task`.
- Routine webhook dispatch with retry key and daily cap.
- Local demo with a simulated bot, 39 tests, CI on Linux, macOS and Windows.
