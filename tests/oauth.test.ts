import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  auth,
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, test } from "vitest";
import type { OAuthConfig } from "../src/config.js";
import { OAuthStore } from "../src/oauth/store.js";
import { ADMIN, type Board, startBoard } from "./support/board.js";

const PASSWORD = "owner-password-1234567890";
const REDIRECT = "http://localhost:4000/callback";

let board: Board;
afterEach(async () => {
  // Tests without a board must not close the previous one twice.
  const open = board as Board | undefined;
  board = undefined as never;
  await open?.close();
});

function oauthSettings(extra: Partial<OAuthConfig> = {}): OAuthConfig {
  return {
    publicUrl: "http://127.0.0.1",
    ownerPassword: PASSWORD,
    redirectHosts: [],
    staticClientId: "grokbot-crew",
    ...extra,
  };
}

const startWithOAuth = (extra: Partial<OAuthConfig> = {}) =>
  startBoard({ oauth: oauthSettings(extra) });

function origin() {
  return new URL(board.url).origin;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authorizeUrl(clientId: string, challenge: string, redirect = REDIRECT) {
  const url = new URL("/authorize", origin());
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: board.url,
  }).toString();
  return url;
}

/** Opens the approval page and returns the hidden request id. */
async function openApproval(url: URL): Promise<string> {
  const page = await fetch(url);
  expect(page.status).toBe(200);
  const html = await page.text();
  const match = /name="request_id" value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error("no request id on the approval page");
  return match[1];
}

function answer(requestId: string, fields: Record<string, string>) {
  return fetch(new URL("/authorize", origin()), {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request_id: requestId, ...fields }),
  });
}

function token(fields: Record<string, string>) {
  return fetch(new URL("/token", origin()), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

/** Runs the whole flow with the fixed client id, like Grok Bot does. */
async function signIn(role: string) {
  const { verifier, challenge } = pkce();
  const requestId = await openApproval(authorizeUrl("grokbot-crew", challenge));
  const approved = await answer(requestId, { action: "approve", role, password: PASSWORD });
  expect(approved.status).toBe(302);
  const back = new URL(approved.headers.get("location") ?? "");
  const code = back.searchParams.get("code") ?? "";
  const response = await token({
    grant_type: "authorization_code",
    client_id: "grokbot-crew",
    code,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { access_token: string; refresh_token: string };
}

async function callAs(accessToken: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(board.url), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );
  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  await client.close();
  return tools;
}

describe("discovery", () => {
  test("a 401 on /mcp points to the resource metadata", async () => {
    board = await startWithOAuth();
    const response = await fetch(board.url, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${origin()}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  test("publishes resource and authorization server metadata", async () => {
    board = await startWithOAuth();
    const resource = await (
      await fetch(`${origin()}/.well-known/oauth-protected-resource/mcp`)
    ).json();
    expect(resource).toMatchObject({ resource: board.url, authorization_servers: [origin()] });
    const server = await (await fetch(`${origin()}/.well-known/oauth-authorization-server`)).json();
    expect(server).toMatchObject({
      issuer: origin(),
      authorization_endpoint: `${origin()}/authorize`,
      token_endpoint: `${origin()}/token`,
      registration_endpoint: `${origin()}/register`,
      code_challenge_methods_supported: ["S256"],
    });
  });

  test("without OAuth settings the routes do not exist", async () => {
    board = await startBoard();
    const response = await fetch(`${origin()}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(404);
  });
});

describe("fixed client id (the Grok Bot form)", () => {
  test("a bot signs in and gets only its own tools", async () => {
    board = await startWithOAuth();
    const tokens = await signIn("bot:vagas");
    const tools = await callAs(tokens.access_token);
    expect(tools).toEqual(["complete_task", "get_task", "my_tasks", "report_progress"]);
  });

  test("admin signs in and gets the admin tools", async () => {
    board = await startWithOAuth();
    const tokens = await signIn("admin");
    expect(await callAs(tokens.access_token)).toContain("list_bots");
  });

  test("the static admin token keeps working next to OAuth", async () => {
    board = await startWithOAuth();
    expect(await callAs(ADMIN)).toContain("list_bots");
  });

  test("the approval redirect carries state and iss", async () => {
    board = await startWithOAuth();
    const requestId = await openApproval(authorizeUrl("grokbot-crew", pkce().challenge));
    const approved = await answer(requestId, {
      action: "approve",
      role: "bot:qa",
      password: PASSWORD,
    });
    const back = new URL(approved.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(back.searchParams.get("iss")).toBe(origin());
  });

  test("the approval page can't be framed and runs no scripts", async () => {
    board = await startWithOAuth();
    const page = await fetch(authorizeUrl("grokbot-crew", pkce().challenge));
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("content-security-policy")).toContain("http://localhost:4000");
  });
});

describe("approval page", () => {
  test("a wrong password gives no code", async () => {
    board = await startWithOAuth();
    const requestId = await openApproval(authorizeUrl("grokbot-crew", pkce().challenge));
    const wrong = await answer(requestId, { action: "approve", role: "admin", password: "nope" });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("Wrong password");
  });

  test("five wrong passwords lock the page, even for the right one", async () => {
    board = await startWithOAuth();
    const requestId = await openApproval(authorizeUrl("grokbot-crew", pkce().challenge));
    for (let i = 0; i < 5; i++) {
      await answer(requestId, { action: "approve", role: "admin", password: `wrong-${i}` });
    }
    const right = await answer(requestId, { action: "approve", role: "admin", password: PASSWORD });
    expect(right.status).toBe(400);
    expect(await right.text()).toContain("Too many wrong passwords");
  });

  test("deny sends access_denied back to the client", async () => {
    board = await startWithOAuth();
    const requestId = await openApproval(authorizeUrl("grokbot-crew", pkce().challenge));
    const denied = await answer(requestId, { action: "deny" });
    expect(denied.status).toBe(302);
    expect(new URL(denied.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "access_denied",
    );
  });

  test("a role that is not on the board is refused", async () => {
    board = await startWithOAuth();
    const requestId = await openApproval(authorizeUrl("grokbot-crew", pkce().challenge));
    const odd = await answer(requestId, {
      action: "approve",
      role: "bot:ghost",
      password: PASSWORD,
    });
    expect(odd.status).toBe(400);
  });

  test("an unknown client never gets redirected", async () => {
    board = await startWithOAuth();
    const response = await fetch(authorizeUrl("someone-else", pkce().challenge), {
      redirect: "manual",
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  test("a redirect outside the allow list is refused without redirecting", async () => {
    board = await startWithOAuth({ redirectHosts: ["grok.com"] });
    const response = await fetch(authorizeUrl("grokbot-crew", pkce().challenge), {
      redirect: "manual",
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  test("plain PKCE or no PKCE is refused", async () => {
    board = await startWithOAuth();
    const url = authorizeUrl("grokbot-crew", "abc");
    url.searchParams.set("code_challenge_method", "plain");
    const response = await fetch(url, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "invalid_request",
    );
  });
});

describe("token endpoint", () => {
  async function codeFor(role: string) {
    const { verifier, challenge } = pkce();
    const requestId = await openApproval(authorizeUrl("grokbot-crew", challenge));
    const approved = await answer(requestId, { action: "approve", role, password: PASSWORD });
    const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
    return { code, verifier };
  }

  test("a code works once", async () => {
    board = await startWithOAuth();
    const { code, verifier } = await codeFor("bot:vagas");
    const fields = {
      grant_type: "authorization_code",
      client_id: "grokbot-crew",
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    };
    expect((await token(fields)).status).toBe(200);
    const again = await token(fields);
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("a wrong PKCE verifier burns the code", async () => {
    board = await startWithOAuth();
    const { code, verifier } = await codeFor("bot:vagas");
    const base = {
      grant_type: "authorization_code",
      client_id: "grokbot-crew",
      code,
      redirect_uri: REDIRECT,
    };
    const wrong = await token({ ...base, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect((await token({ ...base, code_verifier: verifier })).status).toBe(400);
  });

  test("refresh rotates, and a replayed refresh token kills the tokens of that sign-in", async () => {
    board = await startWithOAuth();
    const first = await signIn("bot:vagas");
    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: "grokbot-crew",
      refresh_token: first.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as { access_token: string };
    expect(await callAs(second.access_token)).toContain("my_tasks");

    const replay = await token({
      grant_type: "refresh_token",
      client_id: "grokbot-crew",
      refresh_token: first.refresh_token,
    });
    expect(replay.status).toBe(400);
    const blocked = await fetch(board.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${second.access_token}` },
      body: "{}",
    });
    expect(blocked.status).toBe(401);
  });

  test("a bot removed from the config loses its OAuth access", async () => {
    board = await startWithOAuth();
    const tokens = await signIn("bot:qa");
    board.config.bots = board.config.bots.filter((bot) => bot.name !== "qa");
    const response = await fetch(board.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  test("the audit log never holds a token, code or password", async () => {
    board = await startWithOAuth();
    const tokens = await signIn("bot:vagas");
    const log = board.auditLines.join("\n");
    expect(log).toContain("oauth_approved");
    expect(log).toContain("oauth_token");
    expect(log).not.toContain(tokens.access_token);
    expect(log).not.toContain(tokens.refresh_token);
    expect(log).not.toContain(PASSWORD);
  });
});

describe("dynamic registration with the official MCP client", () => {
  test("the SDK registers, gets approved and calls a tool", async () => {
    board = await startWithOAuth();
    const saved: Record<string, unknown> = {};
    let authorizationUrl: URL | undefined;
    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return REDIRECT;
      },
      get clientMetadata() {
        return {
          client_name: "SDK test",
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        };
      },
      clientInformation: () => saved.client as never,
      saveClientInformation: (info) => {
        saved.client = info;
      },
      tokens: () => saved.tokens as never,
      saveTokens: (tokens) => {
        saved.tokens = tokens;
      },
      redirectToAuthorization: (url) => {
        authorizationUrl = url;
      },
      saveCodeVerifier: (verifier) => {
        saved.verifier = verifier;
      },
      codeVerifier: () => saved.verifier as string,
      saveDiscoveryState: (state) => {
        saved.discovery = state;
      },
      discoveryState: () => saved.discovery as never,
    };

    expect(await auth(provider, { serverUrl: board.url })).toBe("REDIRECT");
    const requestId = await openApproval(authorizationUrl as URL);
    const approved = await answer(requestId, {
      action: "approve",
      role: "bot:vagas",
      password: PASSWORD,
    });
    const back = new URL(approved.headers.get("location") ?? "");
    const code = back.searchParams.get("code") ?? "";
    expect(
      await auth(provider, {
        serverUrl: board.url,
        authorizationCode: code,
        iss: back.searchParams.get("iss") ?? undefined,
      }),
    ).toBe("AUTHORIZED");

    const client = new Client({ name: "sdk", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(board.url), { authProvider: provider }),
    );
    const result = await client.callTool({ name: "my_tasks", arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
  });
});

describe("token store", () => {
  test("access tokens expire after an hour, refresh tokens keep working", () => {
    let now = 1_000_000;
    const store = new OAuthStore(":memory:", () => now);
    store.ensureStaticClient("grokbot-crew");
    const tokens = store.issueTokens("grokbot-crew", "bot:vagas");
    expect(store.roleForAccessToken(tokens.access_token)).toBe("bot:vagas");
    now += 3600;
    expect(store.roleForAccessToken(tokens.access_token)).toBeUndefined();
    const next = store.refresh("grokbot-crew", tokens.refresh_token);
    expect(next.ok).toBe(true);
    store.close();
  });

  test("a replay only revokes that role, not other bots on the same client", () => {
    const store = new OAuthStore(":memory:");
    store.ensureStaticClient("grokbot-crew");
    const vagas = store.issueTokens("grokbot-crew", "bot:vagas");
    const qa = store.issueTokens("grokbot-crew", "bot:qa");
    expect(store.refresh("grokbot-crew", vagas.refresh_token).ok).toBe(true);
    expect(store.refresh("grokbot-crew", vagas.refresh_token)).toEqual({
      ok: false,
      reason: "reused",
    });
    expect(store.roleForAccessToken(qa.access_token)).toBe("bot:qa");
    store.close();
  });

  test("a database copy holds hashes, not tokens", () => {
    const path = join(mkdtempSync(join(tmpdir(), "crew-")), "crew.db");
    const store = new OAuthStore(path);
    store.ensureStaticClient("grokbot-crew");
    const tokens = store.issueTokens("grokbot-crew", "admin");
    store.close();
    const db = new DatabaseSync(path);
    const dump = JSON.stringify(db.prepare("SELECT * FROM oauth_tokens").all());
    db.close();
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);
  });
});

describe("owner tools", () => {
  test("lists live sign-ins and revokes one role", () => {
    const store = new OAuthStore(":memory:");
    store.ensureStaticClient("grokbot-crew");
    const vagas = store.issueTokens("grokbot-crew", "bot:vagas");
    store.issueTokens("grokbot-crew", "bot:qa");
    expect(store.connections().map((row) => row.role)).toEqual(["bot:qa", "bot:vagas"]);
    expect(store.revoke("grokbot-crew", "bot:vagas")).toBe(2);
    expect(store.roleForAccessToken(vagas.access_token)).toBeUndefined();
    expect(store.connections().map((row) => row.role)).toEqual(["bot:qa"]);
    store.close();
  });
});
