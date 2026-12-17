# Configuration

Two places, on purpose:

- **`.env`**: secrets and the list of bots (tokens, webhook URLs and keys). Never in git.
- **`grokbot-crew.config.json`**: the rules (profile, limits, tool and bot switches). No secrets,
  so you can read it, diff it and share a copy.

The server reads `grokbot-crew.config.json` from the folder it runs in, or the file named in
`GROKBOT_CREW_CONFIG`. No file is fine: then it runs read-only with a limit of 20 per day.

## Profiles

| Profile    | Orchestrator tools                                               |
| ---------- | ---------------------------------------------------------------- |
| `readonly` | `list_bots`, `list_tasks`, `get_task`, `wait_for_task` (default) |
| `standard` | readonly + `dispatch_task`, `dispatch_many`                      |
| `full`     | standard + `cancel_task`                                         |

Bot tools (`my_tasks`, `get_task`, `report_progress`, `complete_task`) are always on, and a bot
always sees only its own tasks. That one has no switch.

## The file

```jsonc
{
  "profile": "standard", // readonly | standard | full
  "dailyLimit": 20, // whole number, or "unlimited" for all bots together
  "tools": {
    // optional: turn single tools on or off after the profile
    "cancel_task": true
  },
  "bots": {
    // optional: per bot, names must be in GROKBOT_CREW_BOTS
    "vagas": { "dailyLimit": 10 },
    "qa": { "dispatch": false } // dispatch_task refuses this bot; its own tools still work
  }
}
```

Unknown keys, a bad profile, a limit of 0 or a bot that is not in `GROKBOT_CREW_BOTS` stop the
server at startup with a message that names the field.

## Two ready-made modes

- **Controlled** ([examples/controlled.config.json](../examples/controlled.config.json)): for anyone
  who uses this repo. Standard profile, 20 runs a day, 10 for one bot, one bot pull-only.
- **Unrestricted** ([examples/unrestricted.config.json](../examples/unrestricted.config.json)): all
  tools, no daily cap. For your own bots when you watch the bill yourself.

```bash
cp examples/unrestricted.config.json grokbot-crew.config.json
```

`"unlimited"` is never a default. You have to write it, and the server prints a warning at every
start: `warning: no daily limit for all bots. Every dispatch spends your Grok plan.`

## Env overrides

Env wins over the file, so you can change one thing on one machine without editing it:

| Variable                      | What it does                                        |
| ----------------------------- | --------------------------------------------------- |
| `GROKBOT_CREW_PROFILE`        | `readonly`, `standard` or `full`                    |
| `GROKBOT_CREW_DAILY_LIMIT`    | number or `unlimited`. Anything else stops startup  |
| `GROKBOT_CREW_CONFIG`         | path of the config file (must exist if set)         |
| `GROKBOT_CREW_ALLOW_DISPATCH` | old switch from 0.1.0: `1` means profile `standard` |

Order: env profile, then the file, then `GROKBOT_CREW_ALLOW_DISPATCH`, then `readonly`.

## Daily limit on the setup page

With OAuth on, the setup page (`/setup`) shows the sends used today and can change the daily limit
without a restart. A value saved there wins over `GROKBOT_CREW_DAILY_LIMIT` and the config file,
until you click "Use N again" on the page. Order, from strongest: setup page, env, file, default 20.

## OAuth sign-in (optional)

Off by default. Turn it on with two env vars, and Grok Bot (or any MCP client) can connect
with a sign-in page instead of a pasted token. The flow is in [SETUP.md](SETUP.md).

| Variable                            | What it does                                                              |
| ----------------------------------- | ------------------------------------------------------------------------- |
| `GROKBOT_CREW_PUBLIC_URL`           | public https address, scheme and host only. Turns OAuth on                |
| `GROKBOT_CREW_OWNER_PASSWORD`       | 16+ characters. You type it on the approval page. Turns OAuth on          |
| `GROKBOT_CREW_OAUTH_CLIENT_ID`      | fixed public client id for forms that ask for one. Default `grokbot-crew` |
| `GROKBOT_CREW_OAUTH_REDIRECT_ALLOW` | exact redirect URIs, comma separated. Empty: every sign-in is refused     |
| `GROKBOT_CREW_OAUTH_ALLOW_DCR`      | `1` opens `/register` (dynamic registration). Off by default              |

Only one of the two first vars set stops startup. A redirect in the allow list must be https
(http only on localhost) with no user info, query or fragment, or startup stops. The static tokens keep working next to OAuth.

See who is signed in and sign one out (same database as the server):

```bash
node --env-file=.env dist/oauth-cli.js list
node --env-file=.env dist/oauth-cli.js revoke grokbot-crew bot:vagas
```
