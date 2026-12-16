#!/usr/bin/env node
import { stderrSink } from "./audit.js";
import { ConfigError, loadConfig } from "./config.js";
import { createHttpServer } from "./http.js";
import { TaskStore } from "./store.js";
import { SERVER_VERSION } from "./version.js";

function start() {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`config: ${error.message}\nSee .env.example.\n`);
      process.exit(1);
    }
    throw error;
  }
}

const config = start();
const store = new TaskStore(config.dbPath);
const server = createHttpServer({ config, store, audit: stderrSink });

server.listen(config.port, config.host, () => {
  process.stderr.write(
    `grokbot-crew-mcp ${SERVER_VERSION} on http://${config.host}:${config.port}/mcp ` +
      `(${config.bots.length} bots, profile ${config.profile}, daily limit ${config.dailyDispatchLimit}` +
      `${config.configFile ? `, config ${config.configFile}` : ""}` +
      `${config.oauth ? `, OAuth on ${config.oauth.publicUrl} client ${config.oauth.staticClientId}` : ""})\n`,
  );
  const unlimited = [
    config.dailyDispatchLimit === "unlimited" ? "all bots" : undefined,
    ...config.bots.filter((bot) => bot.dailyLimit === "unlimited").map((bot) => `bot ${bot.name}`),
  ].filter(Boolean);
  if (config.dailyDispatchLimit === "unlimited") {
    process.stderr.write(
      `warning: no daily limit for ${unlimited.join(", ")}. Every dispatch spends your Grok plan.\n`,
    );
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close();
    store.close();
    process.exit(0);
  });
}
