# Changelog

## 0.1.0 - 2026-12-16

- First release: task board over MCP (Streamable HTTP) for Grok Bots.
- Orchestrator tools: `list_bots`, `list_tasks`, `get_task`, `wait_for_task`;
  `dispatch_task` and `cancel_task` behind `GROKBOT_CREW_ALLOW_DISPATCH`.
- Bot tools: `my_tasks`, `get_task`, `report_progress`, `complete_task`.
- Routine webhook dispatch with retry key and daily cap.
- Local demo with a simulated bot, 39 tests, CI on Linux, macOS and Windows.
