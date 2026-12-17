import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { OAuthConfig } from "../src/config.js";
import { type Board, startBoard } from "./support/board.js";

// The callback Grok Bot's connector really used on 17/12/2026 (it runs on Cursor's servers).
const CURSOR_CALLBACK = "https://www.cursor.com/agents/mcp/oauth/callback";
const PASSWORD = "owner-password-1234567890";

let board: Board;
afterEach(async () => {
  const open = board as Board | undefined;
  board = undefined as never;
  await open?.close();
});

function settings(): OAuthConfig {
  return {
    publicUrl: "http://127.0.0.1",
    ownerPassword: PASSWORD,
    redirectAllow: [CURSOR_CALLBACK],
    allowDcr: false,
    staticClientId: "grokbot-crew",
  };
}

const start = (dbPath = ":memory:") => startBoard({ dbPath, oauth: settings() });
const tempDb = () => join(mkdtempSync(join(tmpdir(), "crew-oauth-")), "crew.db");
const at = (path: string) => new URL(path, board.url);

function form(path: string, fields: Record<string, string>) {
  return fetch(at(path), {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

/** What the connector does first: open /authorize in the browser. Returns the request id. */
async function openApproval() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = at("/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: "grokbot-crew",
    redirect_uri: CURSOR_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "cursor-state",
  }).toString();
  const page = await fetch(url);
  expect(page.status).toBe(200);
  const requestId = /name="request_id" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  expect(requestId).not.toBe("");
  return { requestId, verifier };
}

const approve = (requestId: string, role = "bot:vagas") =>
  form("/authorize", { request_id: requestId, action: "approve", role, password: PASSWORD });

function codeFrom(response: Response) {
  expect(response.status).toBe(302);
  const back = new URL(response.headers.get("location") ?? "");
  expect(`${back.origin}${back.pathname}`).toBe(CURSOR_CALLBACK);
  expect(back.searchParams.get("state")).toBe("cursor-state");
  return back.searchParams.get("code") ?? "";
}

const exchange = (code: string, verifier: string) =>
  form("/token", {
    grant_type: "authorization_code",
    client_id: "grokbot-crew",
    code,
    redirect_uri: CURSOR_CALLBACK,
    code_verifier: verifier,
  });

async function botTools(accessToken: string) {
  const response = await fetch(board.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "cursor-like", version: "1" },
      },
    }),
  });
  return response.status;
}

describe("sign-in with the Cursor callback (how Grok Bot connects)", () => {
  test("authorize, approve, callback, token, then the bot is let in", async () => {
    board = await start();
    const { requestId, verifier } = await openApproval();
    const code = codeFrom(await approve(requestId));
    const tokens = await exchange(code, verifier);
    expect(tokens.status).toBe(200);
    const body = (await tokens.json()) as { access_token: string; refresh_token: string };
    expect(body.refresh_token).toBeTruthy();
    expect(await botTools(body.access_token)).toBe(200);
  });

  test("a restart between opening the page and approving keeps the sign-in", async () => {
    const dbPath = tempDb();
    board = await start(dbPath);
    const { requestId, verifier } = await openApproval();
    await board.close();

    board = await start(dbPath);
    const code = codeFrom(await approve(requestId));
    await board.close();

    // And a restart between approving and the token exchange too.
    board = await start(dbPath);
    expect((await exchange(code, verifier)).status).toBe(200);
  });

  test("a wrong password keeps the same page usable", async () => {
    board = await start();
    const { requestId, verifier } = await openApproval();
    const wrong = await form("/authorize", {
      request_id: requestId,
      action: "approve",
      role: "bot:vagas",
      password: "not-the-password",
    });
    expect(wrong.status).toBe(400);
    const code = codeFrom(await approve(requestId));
    expect((await exchange(code, verifier)).status).toBe(200);
  });

  test("an unknown request says so and is logged", async () => {
    board = await start();
    const response = await approve("made-up-request-id");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("not known here");
    expect(board.auditLines.join("\n")).toContain("oauth_request_unknown");
  });

  test("after 10 minutes the page says it waited too long, and it is logged", async () => {
    board = await start();
    const { requestId } = await openApproval();
    board.tick(10 * 60 * 1000 + 1);
    const response = await approve(requestId);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("waited more than 10 minutes");
    expect(board.auditLines.join("\n")).toContain("oauth_request_expired");
  });

  test("a second submit (double click, back button) says it is already approved, with no new code", async () => {
    board = await start();
    const { requestId, verifier } = await openApproval();
    const code = codeFrom(await approve(requestId));
    const again = await approve(requestId);
    expect(again.status).toBe(200);
    expect(again.headers.get("location")).toBeNull();
    expect(await again.text()).toContain("Already approved");
    expect(board.auditLines.join("\n")).toContain("oauth_request_reused");
    expect((await exchange(code, verifier)).status).toBe(200);
  });

  test("the code still works after 4 minutes, so a slow connector backend is fine", async () => {
    board = await start();
    const { requestId, verifier } = await openApproval();
    const code = codeFrom(await approve(requestId));
    board.tick(4 * 60 * 1000);
    expect((await exchange(code, verifier)).status).toBe(200);
  });

  test.each([
    [
      "a Basic header with an empty secret",
      { Authorization: `Basic ${Buffer.from("grokbot-crew:").toString("base64")}` },
      {},
    ],
    [
      "a client_secret typed by mistake",
      {},
      { client_id: "grokbot-crew", client_secret: "typed-by-mistake" },
    ],
  ])("the public client is let in with %s (PKCE still checked)", async (_name, headers, extra) => {
    board = await start();
    const { requestId, verifier } = await openApproval();
    const code = codeFrom(await approve(requestId));
    const fields: Record<string, string> = {
      grant_type: "authorization_code",
      code,
      redirect_uri: CURSOR_CALLBACK,
      code_verifier: verifier,
      ...extra,
    };
    if (!("Authorization" in headers) && !fields.client_id) fields.client_id = "grokbot-crew";
    const response = await fetch(at("/token"), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields),
    });
    expect(response.status).toBe(200);
  });

  test("every refused token call is logged with a reason, never with the code", async () => {
    board = await start();
    const { requestId } = await openApproval();
    const code = codeFrom(await approve(requestId));
    const refused = await exchange(code, "x".repeat(43));
    expect(refused.status).toBe(400);
    const unknown = await form("/token", { grant_type: "authorization_code", client_id: "nobody" });
    expect(unknown.status).toBe(401);
    const odd = await form("/token", { grant_type: "<script>", client_id: "grokbot-crew" });
    expect(odd.status).toBe(400);
    const refusals = board.auditLines
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === "oauth_token_refused");
    for (const event of refusals) {
      expect(Object.keys(event).sort()).toEqual(["at", "client", "event", "grant", "reason"]);
    }
    expect(refusals.map(({ reason, client, grant }) => ({ reason, client, grant }))).toEqual([
      { reason: "pkce_mismatch", client: "grokbot-crew", grant: "authorization_code" },
      { reason: "unknown_client", client: "unknown", grant: "authorization_code" },
      { reason: "unsupported_grant", client: "grokbot-crew", grant: "other" },
    ]);
    const log = board.auditLines.join("\n");
    expect(log).not.toContain(code);
    expect(log).not.toContain("nobody");
    expect(log).not.toContain("<script>");
  });

  test("the database keeps hashes, not the request id or the code", async () => {
    const dbPath = tempDb();
    board = await start(dbPath);
    const { requestId } = await openApproval();
    const code = codeFrom(await approve((await openApproval()).requestId));
    await board.close();
    board = undefined as never;
    const { readFileSync } = await import("node:fs");
    const raw = [dbPath, `${dbPath}-wal`]
      .map((file) => {
        try {
          return readFileSync(file).toString("latin1");
        } catch {
          return "";
        }
      })
      .join("");
    expect(raw).not.toContain(requestId);
    expect(raw).not.toContain(code);
  });
});
