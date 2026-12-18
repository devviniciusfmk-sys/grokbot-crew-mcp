#!/usr/bin/env node
import { stderrSink } from "./audit.js";
import { type Config, ConfigError, loadConfig, type Transport } from "./config.js";
import { createHttpServer } from "./http.js";
import { serveStdio } from "./stdio.js";
import { TaskStore } from "./store.js";
import { SERVER_VERSION } from "./version.js";

const transport: Transport = process.argv.includes("--stdio") ? "stdio" : "http";

function start() {
  try {
    return loadConfig(process.env, undefined, transport);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`config: ${error.message}\nSee .env.example.\n`);
      process.exit(1);
    }
    throw error;
  }
}

function summary(config: Config): string {
  return (
    `(${config.bots.length} bots, profile ${config.profile}, daily limit ${config.dailyDispatchLimit}` +
    `${config.configFile ? `, config ${config.configFile}` : ""}` +
    `${config.oauth && transport === "http" ? `, OAuth on ${config.oauth.publicUrl} client ${config.oauth.staticClientId}` : ""})`
  );
}

function warnIfUnlimited(config: Config) {
  const unlimited = [
    config.dailyDispatchLimit === "unlimited" ? "all bots" : undefined,
    ...config.bots.filter((bot) => bot.dailyLimit === "unlimited").map((bot) => `bot ${bot.name}`),
  ].filter(Boolean);
  if (config.dailyDispatchLimit === "unlimited") {
    process.stderr.write(
      `warning: no daily limit for ${unlimited.join(", ")}. Every dispatch spends your Grok plan.\n`,
    );
  }
}

const config = start();
const store = new TaskStore(config.dbPath);
const ctx = { config, store, audit: stderrSink };

// stdout belongs to the MCP messages in stdio mode, so every log line goes to stderr.
let close = () => {};
if (transport === "stdio") {
  const server = await serveStdio(ctx);
  process.stderr.write(`grokbot-crew-mcp ${SERVER_VERSION} on stdio ${summary(config)}\n`);
  warnIfUnlimited(config);
  close = () => void server.close();
} else {
  const server = createHttpServer(ctx);
  server.listen(config.port, config.host, () => {
    process.stderr.write(
      `grokbot-crew-mcp ${SERVER_VERSION} on http://${config.host}:${config.port}/mcp ${summary(config)}\n`,
    );
    warnIfUnlimited(config);
  });
  close = () => server.close();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    close();
    store.close();
    process.exit(0);
  });
}
