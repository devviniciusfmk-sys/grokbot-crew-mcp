import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, test } from "vitest";
import { TaskStore } from "../src/store.js";
import { jsonOf, startFakeWebhook, WEBHOOK_KEY } from "./support/board.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Starts the real entry point with --stdio, like Claude Desktop would. */
async function startStdio(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "crew-stdio-"));
  const dbPath = join(dir, "crew.db");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/index.ts", "--stdio"],
    env: { ...getDefaultEnvironment(), GROKBOT_CREW_DB: dbPath, ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  await client.connect(transport);
  cleanups.push(() => client.close());
  return { client, dbPath };
}

describe("stdio mode", () => {
  test("starts without any token and is read-only by default", async () => {
    const { client } = await startStdio({ GROKBOT_CREW_BOTS: "vagas" });
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names).toEqual(["get_task", "list_bots", "list_tasks", "wait_for_task"]);
    const bots = jsonOf(await client.callTool({ name: "list_bots", arguments: {} }));
    expect(bots.bots.map((bot: { name: string }) => bot.name)).toEqual(["vagas"]);
  });

  test("never offers bot tools", async () => {
    const { client } = await startStdio({
      GROKBOT_CREW_BOTS: "vagas",
      GROKBOT_CREW_PROFILE: "full",
    });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("my_tasks");
    expect(names).not.toContain("complete_task");
  });

  test("dispatch calls the webhook and saves the task in the shared database", async () => {
    const webhook = await startFakeWebhook();
    cleanups.push(webhook.close);
    const { client, dbPath } = await startStdio({
      GROKBOT_CREW_BOTS: "vagas",
      GROKBOT_CREW_PROFILE: "standard",
      GROKBOT_CREW_BOT_VAGAS_WEBHOOK_URL: webhook.url,
      GROKBOT_CREW_BOT_VAGAS_WEBHOOK_KEY: WEBHOOK_KEY,
    });
    const data = jsonOf(
      await client.callTool({
        name: "dispatch_task",
        arguments: { bot: "vagas", title: "Find junior roles", instructions: "Remote, Brazil." },
      }),
    );
    expect(data.task.status).toBe("dispatched");
    expect(webhook.calls).toHaveLength(1);
    expect(webhook.calls[0]?.authorization).toBe(`Bearer ${WEBHOOK_KEY}`);

    // The HTTP server reads the same file, so the bot will find this task there.
    const store = new TaskStore(dbPath);
    cleanups.push(() => store.close());
    expect(store.get(data.task.id)?.title).toBe("Find junior roles");
  });
});
