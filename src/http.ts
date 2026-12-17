import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { audit } from "./audit.js";
import { bearerToken, identify, type Principal } from "./auth.js";
import { BotRegistry } from "./bot-registry.js";
import { OAuthServer } from "./oauth/server.js";
import { OAuthStore } from "./oauth/store.js";
import { OwnerGate } from "./owner-gate.js";
import { buildServer } from "./server.js";
import { loadPageSettings, SetupServer } from "./setup/server.js";
import type { ToolContext } from "./tools/context.js";
import { SERVER_VERSION } from "./version.js";

const MAX_BODY_BYTES = 1024 * 1024;

function principalFromClientId(clientId: string | undefined): Principal | undefined {
  if (clientId === "admin") return { kind: "admin" };
  if (clientId?.startsWith("bot:")) return { kind: "bot", bot: clientId.slice(4) };
  return undefined;
}

function toWebRequest(req: IncomingMessage, base: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", base), {
    method: req.method ?? "GET",
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : null,
    duplex: "half",
  } as RequestInit);
}

async function sendWebResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) res.setHeader(name, value);
  if (!response.body) {
    res.end();
    return;
  }
  Readable.fromWeb(response.body as unknown as NodeReadableStream).pipe(res);
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** HTTP front door: /healthz, /mcp for the orchestrator and the bots, and with OAuth on, /setup. */
export function createHttpServer(ctx: ToolContext): Server {
  const mcp = createMcpHandler(
    ({ authInfo }) => {
      const principal = principalFromClientId(authInfo?.clientId);
      if (!principal) throw new Error("request reached MCP without a principal");
      return buildServer(principal, ctx);
    },
    {
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (error) => process.stderr.write(`mcp: ${error.name}\n`),
    },
  );

  const settings = ctx.config.oauth;
  const oauthStore = settings ? new OAuthStore(ctx.config.dbPath) : undefined;
  // One gate for both pages, so wrong passwords count together.
  const gate = settings ? new OwnerGate(settings.ownerPassword, ctx.now) : undefined;
  const registry = settings
    ? new BotRegistry(ctx.config.dbPath, settings.ownerPassword, ctx.now)
    : undefined;
  const baseLimit = ctx.config.dailyDispatchLimit;
  if (registry) loadPageSettings(ctx.config, registry, ctx.audit);
  const oauth =
    settings && oauthStore && gate
      ? new OAuthServer(ctx.config, settings, oauthStore, gate, ctx.audit, ctx.now)
      : undefined;
  const dropped = oauth?.dropUnknownRoles() ?? 0;
  if (dropped > 0) audit(ctx.audit, "oauth_unknown_roles_revoked", { tokens: dropped });
  const setup =
    settings && registry && gate
      ? new SetupServer(
          ctx.config,
          settings,
          registry,
          gate,
          ctx.audit,
          {
            baseLimit,
            usedToday: () => ctx.store.dispatchesToday(),
            revokeRole: (role) => oauth?.revokeRole(role) ?? 0,
          },
          ctx.now,
        )
      : undefined;

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/healthz" && req.method === "GET") {
      json(res, 200, { ok: true, version: SERVER_VERSION });
      return;
    }
    try {
      if (oauth && (await oauth.handle(req, res, path))) return;
      if (setup && (await setup.handle(req, res, path))) return;
    } catch (error) {
      process.stderr.write(`oauth/setup: ${error instanceof Error ? error.name : "unknown"}\n`);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      return;
    }
    if (path !== "/mcp") {
      json(res, 404, { error: "not found" });
      return;
    }
    const token = bearerToken(req.headers.authorization);
    const principal = identify(ctx.config, token) ?? oauth?.principalFor(token);
    if (!principal) {
      json(
        res,
        401,
        { error: "missing or wrong bearer token" },
        { "WWW-Authenticate": oauth ? oauth.challenge() : 'Bearer realm="grokbot-crew"' },
      );
      return;
    }
    const clientId = principal.kind === "admin" ? "admin" : `bot:${principal.bot}`;
    try {
      const response = await mcp.fetch(
        toWebRequest(req, `http://${req.headers.host ?? "localhost"}`),
        {
          authInfo: { token: "-", clientId, scopes: [] },
        },
      );
      await sendWebResponse(res, response);
    } catch (error) {
      process.stderr.write(`http: ${error instanceof Error ? error.name : "unknown"}\n`);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    }
  });
  server.on("close", () => {
    oauthStore?.close();
    registry?.close();
  });
  return server;
}
