import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type Config, PROFILES } from "../../src/config.js";
import { createHttpServer } from "../../src/http.js";
import { TaskStore } from "../../src/store.js";

export const ADMIN = "admin-token-aaaaaaaaaaaaaaaaaaaa";
export const VAGAS = "vagas-token-bbbbbbbbbbbbbbbbbbbb";
export const QA = "qa-token-cccccccccccccccccccccccc";
export const WEBHOOK_KEY = "webhook-key-dddddddddddddddddddd";

export interface WebhookCall {
  authorization: string | undefined;
  body: Record<string, unknown>;
}

/** Stands in for Grok Bot's routine webhook. Answers with the status you set. */
export async function startFakeWebhook() {
  const calls: WebhookCall[] = [];
  const state = { status: 200, delayMs: 0, location: undefined as string | undefined };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({ authorization: req.headers.authorization, body: JSON.parse(raw) });
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
    if (res.destroyed) return;
    res.writeHead(state.status, {
      "Content-Type": "application/json",
      ...(state.location ? { Location: state.location } : {}),
    });
    res.end(JSON.stringify({ accepted: state.status === 200 }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/routine`,
    calls,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export interface Board {
  url: string;
  config: Config;
  store: TaskStore;
  auditLines: string[];
  webhook: Awaited<ReturnType<typeof startFakeWebhook>>;
  connect: (token: string) => Promise<Client>;
  /** Moves the board's clock forward (wait_for_task and OAuth expiry use it). */
  tick: (ms: number) => void;
  close: () => Promise<void>;
}

export async function startBoard(overrides: Partial<Config> = {}): Promise<Board> {
  const webhook = await startFakeWebhook();
  const config: Config = {
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    adminToken: ADMIN,
    bots: [
      {
        name: "vagas",
        token: VAGAS,
        webhookUrl: webhook.url,
        webhookKey: WEBHOOK_KEY,
        dispatch: true,
      },
      { name: "qa", token: QA, dispatch: true },
    ],
    profile: "full",
    tools: new Set(PROFILES.full),
    dailyDispatchLimit: 20,
    webhookTimeoutMs: 500,
    ...overrides,
  };
  const store = new TaskStore(":memory:");
  const auditLines: string[] = [];
  let clock = 0;
  const http: Server = createHttpServer({
    config,
    store,
    audit: (line) => auditLines.push(line),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  // The real port is known only now. OAuth reads publicUrl on each request.
  if (config.oauth) config.oauth.publicUrl = new URL(url).origin;
  const clients: Client[] = [];

  return {
    url,
    config,
    store,
    auditLines,
    webhook,
    tick: (ms) => {
      clock += ms;
    },
    connect: async (token) => {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      clients.push(client);
      return client;
    },
    close: async () => {
      for (const client of clients) await client.close();
      http.closeAllConnections();
      await new Promise<void>((r) => http.close(() => r()));
      await webhook.close();
      store.close();
    },
  };
}

export function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
}

// biome-ignore lint/suspicious/noExplicitAny: tests read loose JSON from tool results
export function jsonOf<T = Record<string, any>>(result: unknown): T {
  return JSON.parse(textOf(result)) as T;
}

export function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}
