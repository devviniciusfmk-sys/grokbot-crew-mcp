#!/usr/bin/env node
import { OAuthStore } from "./oauth/store.js";

/**
 * Small owner tool for OAuth sign-ins. Reads the same database as the server.
 *   node dist/oauth-cli.js list
 *   node dist/oauth-cli.js revoke <client_id> [role]
 */
const [command, clientId, role] = process.argv.slice(2);
const store = new OAuthStore(process.env.GROKBOT_CREW_DB?.trim() || "data/crew.db");

try {
  if (command === "list") {
    const rows = store.connections();
    if (rows.length === 0) process.stdout.write("No one is signed in with OAuth.\n");
    for (const row of rows) {
      const until = new Date(row.until * 1000).toISOString().slice(0, 10);
      process.stdout.write(`${row.clientId}\t${row.role}\t${row.name ?? "-"}\tuntil ${until}\n`);
    }
  } else if (command === "revoke" && clientId) {
    const removed = store.revoke(clientId, role);
    process.stdout.write(`Removed ${removed} tokens. That sign-in must approve again.\n`);
  } else {
    process.stderr.write("Usage: oauth-cli list | oauth-cli revoke <client_id> [role]\n");
    process.exitCode = 2;
  }
} finally {
  store.close();
}
