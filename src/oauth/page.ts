/** The approval page the owner sees when Grok Bot asks to connect. Plain HTML, no scripts. */

export interface ApprovalPage {
  requestId: string;
  clientName: string;
  redirectHost: string;
  roles: string[];
  error?: string;
}

function html(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function roleLabel(role: string): string {
  return role === "admin"
    ? "admin (orchestrator, every bot)"
    : `bot ${role.slice(4)} (only its own tasks)`;
}

const STYLE = `
body{font:16px/1.5 system-ui,sans-serif;background:#0f1115;color:#e6e6e6;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#171a21;border:1px solid #2a2f3a;border-radius:12px;padding:28px;max-width:420px;width:calc(100% - 32px)}
h1{font-size:20px;margin:0 0 4px}p{margin:8px 0;color:#b8bcc6}b{color:#fff}
label{display:block;margin:16px 0 6px;font-size:14px}
select,input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #2a2f3a;background:#0f1115;color:#e6e6e6;font:inherit}
.row{display:flex;flex-direction:row-reverse;gap:8px;margin-top:20px}button{flex:1;padding:10px;border-radius:8px;border:0;font:inherit;cursor:pointer}
.ok{background:#4f7cff;color:#fff}.no{background:#2a2f3a;color:#e6e6e6}
.error{background:#3a1d22;border:1px solid #6b2a33;color:#ffb3bd;padding:8px 10px;border-radius:8px}
small{color:#8a8f99}`;

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export function approvalPage(page: ApprovalPage): string {
  const options = page.roles
    .map((role) => `<option value="${html(role)}">${html(roleLabel(role))}</option>`)
    .join("");
  const error = page.error ? `<p class="error">${html(page.error)}</p>` : "";
  return layout(
    "Connect to grokbot-crew",
    `<h1>Connect to grokbot-crew</h1>
<p><b>${html(page.clientName)}</b> wants to use this board.</p>
<p><small>After you approve, the browser goes back to <b>${html(page.redirectHost)}</b>.</small></p>
${error}
<form method="post" action="/authorize">
<input type="hidden" name="request_id" value="${html(page.requestId)}">
<label for="role">Connect as</label>
<select id="role" name="role">${options}</select>
<label for="password">Owner password</label>
<input id="password" name="password" type="password" autocomplete="current-password">
<div class="row"><button class="ok" name="action" value="approve">Approve</button><button class="no" name="action" value="deny">Deny</button></div>
</form>`,
  );
}

export function errorPage(message: string): string {
  return layout(
    "Can't connect",
    `<h1>Can't connect</h1><p class="error">${html(message)}</p><p><small>Start again from Grok Bot.</small></p>`,
  );
}
