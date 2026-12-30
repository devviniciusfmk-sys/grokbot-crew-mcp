/**
 * Runs the whole loop on your machine, no Grok account needed:
 * the orchestrator dispatches a task, a simulated Grok Bot gets the webhook,
 * reports progress through MCP and finishes the task.
 * The bot here is a small script, not the real Grok Bot.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { PROFILES } from "../src/config.js";
import { createHttpServer } from "../src/http.js";
import { TaskStore } from "../src/store.js";

const ADMIN = "demo-admin-token-000000000000";
const BOT = "demo-vagas-token-000000000000";
const KEY = "demo-webhook-key-000000000000";

const gray = (s: string) => `\x1b[90m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

function json(result: unknown) {
  return JSON.parse((result as { content: { text: string }[] }).content[0]?.text ?? "{}");
}

async function connect(url: string, token: string) {
  const client = new Client({ name: "demo", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

let boardUrl = "";

// Simulated Grok Bot: its routine starts when the webhook is called.
const fakeGrok = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const run = JSON.parse(raw) as { task_id: string; title: string };
  res.writeHead(200).end();
  console.log(yellow(`  [grok bot "vagas"] routine started by webhook for ${run.task_id}`));
  const bot = await connect(boardUrl, BOT);
  await bot.callTool({
    name: "report_progress",
    arguments: { id: run.task_id, note: "Checked 12 job boards" },
  });
  console.log(yellow('  [grok bot "vagas"] report_progress -> in_progress'));
  await bot.callTool({
    name: "complete_task",
    arguments: {
      id: run.task_id,
      status: "done",
      result: "Found 3 remote AI engineer roles open to Brazil (demo data).",
    },
  });
  console.log(yellow('  [grok bot "vagas"] complete_task -> done'));
  await bot.close();
});
fakeGrok.listen(0, "127.0.0.1");
await once(fakeGrok, "listening");
const hookUrl = `http://127.0.0.1:${(fakeGrok.address() as AddressInfo).port}/routine`;

const store = new TaskStore(":memory:");
const board = createHttpServer({
  config: {
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    adminToken: ADMIN,
    bots: [{ name: "vagas", token: BOT, webhookUrl: hookUrl, webhookKey: KEY, dispatch: true }],
    profile: "full",
    tools: new Set(PROFILES.full),
    dailyDispatchLimit: 20,
    webhookTimeoutMs: 5000,
  },
  store,
  audit: (line) => console.log(gray(`  audit ${line}`)),
  pollMs: 200,
});
board.listen(0, "127.0.0.1");
await once(board, "listening");
boardUrl = `http://127.0.0.1:${(board.address() as AddressInfo).port}/mcp`;

console.log(cyan(`\ngrokbot-crew-mcp demo  ${gray(boardUrl)}\n`));
const admin = await connect(boardUrl, ADMIN);
const tools = (await admin.listTools()).tools.map((t) => t.name);
console.log(`${cyan("orchestrator")} tools: ${tools.join(", ")}`);

const bots = json(await admin.callTool({ name: "list_bots", arguments: {} }));
console.log(
  `${cyan("orchestrator")} list_bots -> ${bots.bots.map((b: { name: string }) => b.name).join(", ")}`,
);

const { task } = json(
  await admin.callTool({
    name: "dispatch_task",
    arguments: {
      bot: "vagas",
      title: "Find AI engineer roles this week",
      instructions:
        "Look for remote AI engineer roles open to Brazil. Only official ATS pages.",
      mission: "M-016-demo",
    },
  }),
);
console.log(`${cyan("orchestrator")} dispatch_task -> ${task.id} (${task.status})`);

const done = json(
  await admin.callTool({ name: "wait_for_task", arguments: { id: task.id, timeoutSeconds: 30 } }),
);
console.log(`${cyan("orchestrator")} wait_for_task -> ${green(done.task.status)}`);
console.log(`  result: ${done.task.result}`);
console.log(`  notes:  ${done.notes.map((n: { text: string }) => n.text).join(" | ")}\n`);

await admin.close();
board.closeAllConnections();
board.close();
fakeGrok.close();
store.close();
