/** The setup page: the owner adds, changes and removes bots in the browser. Plain HTML, no scripts. */
import type { Limit } from "../config.js";
import { html, layout } from "../oauth/page.js";

export interface BotLine {
  name: string;
  fromPage: boolean;
  /** "none", "set", or "unreadable" (a key is saved but the owner password changed). */
  webhook: "none" | "set" | "unreadable";
  /** Only scheme and host of the webhook, never the full address. */
  webhookHost?: string;
  dispatch: boolean;
}

export interface FormValues {
  name: string;
  webhookUrl: string;
  dispatch: boolean;
}

export interface LimitInfo {
  value: Limit;
  usedToday: number;
  /** true: set on this page. false: from .env or the config file. */
  fromPage: boolean;
  /** The value from .env or the config file. */
  base: Limit;
}

export interface Dashboard {
  csrf: string;
  bots: BotLine[];
  limit: LimitInfo;
  mcpUrl: string;
  clientId: string;
  notice?: string;
  error?: string;
  form?: FormValues;
}

const EXTRA_STYLE = `
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #2a2f3a;vertical-align:top}
th{color:#8a8f99;font-weight:500}
.tag{display:inline-block;padding:1px 8px;border-radius:999px;background:#2a2f3a;font-size:12px}
.warn{color:#ffcf70}
.notice{background:#16301f;border:1px solid #2b5c3c;color:#a8f0c0;padding:8px 10px;border-radius:8px}
.box{background:#0f1115;border:1px solid #2a2f3a;border-radius:8px;padding:10px 12px;margin:12px 0}
.box code{word-break:break-all}
.check{display:flex;gap:8px;align-items:center;margin-top:16px}.check input{width:auto}
.inline{display:inline}.inline button{padding:4px 10px;font-size:13px}
h2{font-size:16px;margin:24px 0 4px}
header{display:flex;justify-content:space-between;align-items:center;gap:12px}
header button{flex:none;padding:6px 12px}`;

function webhookText(bot: BotLine): string {
  if (bot.webhook === "set") return `on <small>(${html(bot.webhookHost ?? "")})</small>`;
  if (bot.webhook === "unreadable") {
    return '<span class="warn">key can\'t be read. Save the bot again with its key.</span>';
  }
  return "<small>none, the bot only pulls</small>";
}

function botRow(bot: BotLine, csrf: string): string {
  const where = bot.fromPage ? "this page" : ".env";
  const remove = bot.fromPage
    ? `<form class="inline" method="post" action="/setup/bots/remove"><input type="hidden" name="csrf" value="${html(csrf)}"><input type="hidden" name="name" value="${html(bot.name)}"><button class="no">Remove</button></form>`
    : "<small>edit in .env</small>";
  return `<tr><td><b>${html(bot.name)}</b></td><td><span class="tag">${where}</span></td><td>${webhookText(bot)}</td><td>${bot.dispatch ? "on" : "off"}</td><td>${remove}</td></tr>`;
}

function limitSection(limit: LimitInfo, csrf: string): string {
  const used =
    limit.value === "unlimited"
      ? `<b>${limit.usedToday}</b> sends today, <span class="warn">no limit</span>`
      : `<b>${limit.usedToday} of ${limit.value}</b> sends used today`;
  const source = limit.fromPage
    ? `set on this page (.env or config file says ${html(String(limit.base))})`
    : "from .env or the config file";
  const reset = limit.fromPage
    ? `<button class="no" name="action" value="reset" formnovalidate>Use ${html(String(limit.base))} again</button>`
    : "";
  return `<h2>Daily limit</h2>
<p>${used}. <small>All bots together. Counts reset at 00:00 UTC (21:00 in Brasília). Every send runs a routine and spends your Grok plan.</small></p>
<p><small>Now: ${source}.</small></p>
<form method="post" action="/setup/limit">
<input type="hidden" name="csrf" value="${html(csrf)}">
<label for="limit">Sends per day</label>
<input id="limit" name="limit" value="${html(String(limit.value))}" placeholder="20 or unlimited" required>
<label class="check"><input type="checkbox" name="confirm_unlimited" value="on"> I know "unlimited" has no cap on my Grok plan usage</label>
<div class="row"><button class="ok" name="action" value="save">Save limit</button>${reset}</div>
</form>`;
}

export function loginPage(loginToken: string, error?: string): string {
  return layout(
    "grokbot-crew setup",
    `<h1>grokbot-crew setup</h1>
<p>Add and change your bots here, no terminal needed.</p>
${error ? `<p class="error">${html(error)}</p>` : ""}
<form method="post" action="/setup/login">
<input type="hidden" name="login" value="${html(loginToken)}">
<label for="password">Owner password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button class="ok">Sign in</button></div>
</form>`,
  );
}

export function dashboardPage(page: Dashboard): string {
  const form = page.form ?? { name: "", webhookUrl: "", dispatch: true };
  const rows = page.bots.length
    ? page.bots.map((bot) => botRow(bot, page.csrf)).join("")
    : '<tr><td colspan="5"><small>No bots yet. Add the first one below.</small></td></tr>';
  return layout(
    "grokbot-crew setup",
    `<header><h1>Your bots</h1><form method="post" action="/setup/logout"><input type="hidden" name="csrf" value="${html(page.csrf)}"><button class="no">Sign out</button></form></header>
${page.notice ? `<p class="notice">${html(page.notice)}</p>` : ""}
${page.error ? `<p class="error">${html(page.error)}</p>` : ""}
<table><thead><tr><th>Bot</th><th>Added in</th><th>Webhook</th><th>Dispatch</th><th></th></tr></thead><tbody>${rows}</tbody></table>

${limitSection(page.limit, page.csrf)}

<h2>Add or change a bot</h2>
<p><small>To change a bot from this page, type its name again. Leave the key empty to keep the saved one.</small></p>
<form method="post" action="/setup/bots">
<input type="hidden" name="csrf" value="${html(page.csrf)}">
<label for="name">Name</label>
<input id="name" name="name" value="${html(form.name)}" placeholder="dores" pattern="[a-z][a-z0-9-]{0,31}" required>
<small>Lowercase letters, numbers or dashes.</small>
<label for="webhook_url">Routine webhook URL <small>(optional)</small></label>
<input id="webhook_url" name="webhook_url" value="${html(form.webhookUrl)}" placeholder="https://..." autocomplete="off">
<label for="webhook_key">Webhook key <small>(optional)</small></label>
<input id="webhook_key" name="webhook_key" type="password" autocomplete="new-password">
<small>Both come from Grok Bot: open the routine, then Webhook. Without them the bot only picks up work when it runs.</small>
<label class="check"><input type="checkbox" name="dispatch" value="on"${form.dispatch ? " checked" : ""}> Let the orchestrator send tasks to this bot</label>
<div class="row"><button class="ok">Save bot</button></div>
</form>

<h2>Connect the bot in Grok</h2>
<div class="box">
<p>1. In Grok Bot, add an MCP connector with this address:<br><code>${html(page.mcpUrl)}</code></p>
<p>2. Client ID: <code>${html(page.clientId)}</code>. No secret.</p>
<p>3. Click Sign in, type the owner password and choose <b>bot &lt;name&gt;</b>.</p>
</div>`,
    EXTRA_STYLE,
    true,
  );
}
