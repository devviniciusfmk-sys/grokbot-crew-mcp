import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { BotRegistry } from "./bot-registry.js";
import { buildServer } from "./server.js";
import { loadPageSettings } from "./setup/server.js";
import type { ToolContext } from "./tools/context.js";

export interface StdioStreams {
  input?: Readable;
  output?: Writable;
}

/**
 * The orchestrator side over stdin/stdout, for a local client like Claude Desktop.
 * Only admin tools: bots live in the cloud and still talk to the HTTP server.
 * Both can share the same database file, so tasks and the daily limit are the same.
 */
export async function serveStdio(ctx: ToolContext, streams: StdioStreams = {}) {
  const settings = ctx.config.oauth;
  if (settings) {
    // Bots added on the setup page live in the database. Read them once at start.
    const registry = new BotRegistry(ctx.config.dbPath, settings.ownerPassword, ctx.now);
    loadPageSettings(ctx.config, registry, ctx.audit);
    registry.close();
  }
  const server = buildServer({ kind: "admin" }, ctx);
  await server.connect(new StdioServerTransport(streams.input, streams.output));
  return server;
}
