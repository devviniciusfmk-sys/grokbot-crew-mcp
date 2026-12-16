# Contributing

Thanks for looking. This is a small project, so the rules are short.

1. Open an issue first for anything bigger than a typo.
2. One issue, one branch, one small pull request. CI must be green.
3. Run before you push: `npm run lint && npm run typecheck && npm test && npm run demo`.
4. Write commits in plain English: `fix: keep task queued when webhook times out`.
5. Only use Grok Bot features documented at docs.grok.com. No private endpoints.
6. Security problems go to a private advisory, see [SECURITY.md](SECURITY.md).

If you use AI agents to write code, the rules in [AGENTS.md](AGENTS.md) apply to them too.
