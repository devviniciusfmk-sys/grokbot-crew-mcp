import { afterEach, expect, test } from "vitest";
import { ADMIN, type Board, startBoard } from "./support/board.js";

let board: Board;
afterEach(async () => board?.close());

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "old-client", version: "1" },
  },
};

function post(url: string, body: unknown, token?: string) {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("health check answers without a token", async () => {
  board = await startBoard();
  const response = await fetch(board.url.replace("/mcp", "/healthz"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true });
});

test("no token or a wrong token gets 401 and nothing runs", async () => {
  board = await startBoard();
  const none = await post(board.url, initialize);
  expect(none.status).toBe(401);
  expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
  const wrong = await post(board.url, initialize, "x".repeat(32));
  expect(wrong.status).toBe(401);
});

test("unknown paths get 404", async () => {
  board = await startBoard();
  const response = await fetch(board.url.replace("/mcp", "/admin"));
  expect(response.status).toBe(404);
});

test("a 2025-era client (plain initialize) is still served", async () => {
  board = await startBoard();
  const response = await post(board.url, initialize, ADMIN);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("grokbot-crew-mcp");
});
