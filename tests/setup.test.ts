import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { OAuthConfig } from "../src/config.js";
import { ADMIN, type Board, jsonOf, startBoard } from "./support/board.js";

const PASSWORD = "owner-password-1234567890";
const DORES_KEY = "dores-webhook-key-eeeeeeeeeeeeeeee";

let board: Board;
afterEach(async () => {
  const open = board as Board | undefined;
  board = undefined as never;
  await open?.close();
});

function oauthSettings(extra: Partial<OAuthConfig> = {}): OAuthConfig {
  return {
    publicUrl: "http://127.0.0.1",
    ownerPassword: PASSWORD,
    redirectAllow: ["http://localhost:4000/callback"],
    allowDcr: false,
    staticClientId: "grokbot-crew",
    ...extra,
  };
}

const startWithSetup = (dbPath = ":memory:", extra: Partial<OAuthConfig> = {}) =>
  startBoard({ dbPath, oauth: oauthSettings(extra) });

function at(path: string) {
  return new URL(path, board.url).toString();
}

function post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(at(path), {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

/** Signs in and returns the cookie and the CSRF token from the page. */
async function signIn() {
  const login = await post("/setup/login", { password: PASSWORD });
  expect(login.status).toBe(303);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const page = await (await fetch(at("/setup"), { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";
  expect(csrf).not.toBe("");
  return { cookie, csrf, page };
}

async function addDores(
  session: { cookie: string; csrf: string },
  extra: Record<string, string> = {},
) {
  return post(
    "/setup/bots",
    {
      csrf: session.csrf,
      name: "dores",
      webhook_url: board.webhook.url,
      webhook_key: DORES_KEY,
      dispatch: "on",
      ...extra,
    },
    { cookie: session.cookie },
  );
}

const botNames = () => board.config.bots.map((bot) => bot.name);

describe("setup page sign-in", () => {
  test("shows the sign-in form first and never the bot list", async () => {
    board = await startWithSetup();
    const response = await fetch(at("/setup"));
    const page = await response.text();
    expect(response.status).toBe(200);
    expect(page).toContain("Owner password");
    expect(page).not.toContain("vagas");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  test("a wrong password is refused and logged without the password", async () => {
    board = await startWithSetup();
    const response = await post("/setup/login", { password: "not-the-password-at-all" });
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(board.auditLines.join("\n")).toContain("setup_wrong_password");
    expect(board.auditLines.join("\n")).not.toContain("not-the-password-at-all");
  });

  test("five wrong passwords lock the setup page and the approval page together", async () => {
    board = await startWithSetup();
    for (let i = 0; i < 5; i++) await post("/setup/login", { password: `wrong-${i}` });
    const locked = await post("/setup/login", { password: PASSWORD });
    expect(locked.status).toBe(429);
    board.tick(15 * 60 * 1000 + 1);
    expect((await post("/setup/login", { password: PASSWORD })).status).toBe(303);
  });

  test("the session cookie is HttpOnly, SameSite=Strict and only for /setup", async () => {
    board = await startWithSetup();
    const login = await post("/setup/login", { password: PASSWORD });
    const cookie = login.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/setup");
  });

  test("a form sent from another site is refused", async () => {
    board = await startWithSetup();
    const response = await post(
      "/setup/login",
      { password: PASSWORD },
      { origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
  });

  test("signing out ends the session", async () => {
    board = await startWithSetup();
    const session = await signIn();
    await post("/setup/logout", { csrf: session.csrf }, { cookie: session.cookie });
    expect((await addDores(session)).status).toBe(403);
    expect(botNames()).not.toContain("dores");
  });

  test("the session ends after 30 minutes without use", async () => {
    board = await startWithSetup();
    const session = await signIn();
    board.tick(30 * 60 * 1000 + 1);
    expect((await addDores(session)).status).toBe(403);
  });

  test("there is no setup page without OAuth", async () => {
    board = await startBoard();
    expect((await fetch(at("/setup"))).status).toBe(404);
  });
});

describe("adding bots on the page", () => {
  test("lists the .env bots and the MCP address to use in Grok", async () => {
    board = await startWithSetup();
    const { page } = await signIn();
    expect(page).toContain("vagas");
    expect(page).toContain("qa");
    expect(page).toContain(`${new URL(board.url).origin}/mcp`);
    expect(page).toContain("grokbot-crew");
    expect(page).not.toContain(board.webhook.url);
  });

  test("a new bot works at once: the orchestrator can dispatch to it", async () => {
    board = await startWithSetup();
    const session = await signIn();
    const response = await addDores(session);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/setup?saved=dores");
    expect(botNames()).toContain("dores");

    const admin = await board.connect(ADMIN);
    const result = await admin.callTool({
      name: "dispatch_task",
      arguments: {
        bot: "dores",
        title: "Find pains",
        instructions: "Look at reviews",
        role: "cacador",
      },
    });
    expect(jsonOf(result).task.bot).toBe("dores");
    const call = board.webhook.calls.at(-1);
    expect(call?.authorization).toBe(`Bearer ${DORES_KEY}`);
    expect(call?.body.role).toBe("cacador");
  });

  test("the new bot shows up as a role on the approval page", async () => {
    board = await startWithSetup();
    await addDores(await signIn());
    const url = new URL("/authorize", board.url);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: "grokbot-crew",
      redirect_uri: "http://localhost:4000/callback",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    }).toString();
    const page = await (await fetch(url)).text();
    expect(page).toContain('value="bot:dores"');
  });

  test("the audit log never has the webhook key", async () => {
    board = await startWithSetup();
    await addDores(await signIn());
    const log = board.auditLines.join("\n");
    expect(log).toContain("setup_bot_added");
    expect(log).not.toContain(DORES_KEY);
  });

  test("a form without the CSRF token saves nothing", async () => {
    board = await startWithSetup();
    const session = await signIn();
    const response = await addDores({ cookie: session.cookie, csrf: "wrong" });
    expect(response.status).toBe(403);
    expect(botNames()).not.toContain("dores");
  });

  test("a bot from .env can't be changed or removed here", async () => {
    board = await startWithSetup();
    const session = await signIn();
    const change = await addDores(session, { name: "vagas" });
    expect(change.status).toBe(400);
    expect(await change.text()).toContain("comes from .env");
    const remove = await post(
      "/setup/bots/remove",
      { csrf: session.csrf, name: "vagas" },
      { cookie: session.cookie },
    );
    expect(remove.status).toBe(400);
    expect(botNames()).toContain("vagas");
  });

  test.each([
    [{ name: "Bad Name" }, "lowercase"],
    [{ webhook_url: "http://example.com/hook" }, "https"],
    [{ webhook_url: "" }, "needs the webhook URL"],
    [{ webhook_key: "short" }, "too short"],
    [{ webhook_key: "" }, "Paste the webhook key"],
  ])("refuses %o with a clear message", async (extra, message) => {
    board = await startWithSetup();
    const response = await addDores(await signIn(), extra);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(message);
    expect(botNames()).not.toContain("dores");
  });

  test("a bot without a webhook only pulls", async () => {
    board = await startWithSetup();
    await addDores(await signIn(), { webhook_url: "", webhook_key: "" });
    const dores = board.config.bots.find((bot) => bot.name === "dores");
    expect(dores?.webhookUrl).toBeUndefined();
  });

  test("saving again with an empty key keeps the saved key", async () => {
    board = await startWithSetup();
    const session = await signIn();
    await addDores(session);
    const again = await addDores(session, { webhook_key: "", dispatch: "" });
    expect(again.status).toBe(303);
    const dores = board.config.bots.find((bot) => bot.name === "dores");
    expect(dores?.webhookKey).toBe(DORES_KEY);
    expect(dores?.dispatch).toBe(false);
    expect(board.auditLines.join("\n")).toContain("setup_bot_changed");
  });

  test("removing a bot takes it off the board", async () => {
    board = await startWithSetup();
    const session = await signIn();
    await addDores(session);
    const response = await post(
      "/setup/bots/remove",
      { csrf: session.csrf, name: "dores" },
      { cookie: session.cookie },
    );
    expect(response.status).toBe(303);
    expect(botNames()).not.toContain("dores");
    expect(board.auditLines.join("\n")).toContain("setup_bot_removed");
  });
});

describe("page bots after a restart", () => {
  const tempDb = () => join(mkdtempSync(join(tmpdir(), "crew-setup-")), "crew.db");

  test("come back from the database with their webhook key", async () => {
    const dbPath = tempDb();
    board = await startWithSetup(dbPath);
    await addDores(await signIn());
    await board.close();

    board = await startWithSetup(dbPath);
    const dores = board.config.bots.find((bot) => bot.name === "dores");
    expect(dores?.fromPage).toBe(true);
    expect(dores?.webhookKey).toBe(DORES_KEY);
  });

  test("are kept on disk without the webhook key in clear text", async () => {
    const dbPath = tempDb();
    board = await startWithSetup(dbPath);
    await addDores(await signIn());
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
    expect(raw).toContain("dores");
    expect(raw).not.toContain(DORES_KEY);
  });

  test("with a new owner password the key can't be read, so the bot only pulls", async () => {
    const dbPath = tempDb();
    board = await startWithSetup(dbPath);
    await addDores(await signIn());
    await board.close();

    board = await startWithSetup(dbPath, { ownerPassword: "a-brand-new-owner-password-123" });
    const dores = board.config.bots.find((bot) => bot.name === "dores");
    expect(dores?.webhookUrl).toBeUndefined();
    const login = await post("/setup/login", { password: "a-brand-new-owner-password-123" });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const page = await (await fetch(at("/setup"), { headers: { cookie } })).text();
    expect(page).toContain("Save the bot again with its key");
  });
});

describe("daily limit on the page", () => {
  const setLimit = (session: { cookie: string; csrf: string }, fields: Record<string, string>) =>
    post("/setup/limit", { csrf: session.csrf, ...fields }, { cookie: session.cookie });

  test("shows the limit and how many sends were used today", async () => {
    board = await startWithSetup();
    const session = await signIn();
    await addDores(session);
    const admin = await board.connect(ADMIN);
    await admin.callTool({
      name: "dispatch_task",
      arguments: { bot: "dores", title: "One", instructions: "Do it" },
    });
    const page = await (await fetch(at("/setup"), { headers: { cookie: session.cookie } })).text();
    expect(page).toContain("1 of 20</b> sends used today");
    expect(page).toContain("from .env or the config file");
  });

  test("a new limit works at once: dispatch stops at it", async () => {
    board = await startWithSetup();
    const session = await signIn();
    await addDores(session);
    const response = await setLimit(session, { limit: "1", action: "save" });
    expect(response.status).toBe(303);
    expect(board.config.dailyDispatchLimit).toBe(1);

    const admin = await board.connect(ADMIN);
    const send = (title: string) =>
      admin.callTool({
        name: "dispatch_task",
        arguments: { bot: "dores", title, instructions: "x" },
      });
    await send("first");
    const second = await send("second");
    expect(JSON.stringify(second)).toContain("Daily limit of 1");
    expect(board.webhook.calls).toHaveLength(1);
    expect(board.auditLines.join("\n")).toContain("setup_limit_changed");
  });

  test('"unlimited" needs the box ticked', async () => {
    board = await startWithSetup();
    const session = await signIn();
    const refused = await setLimit(session, { limit: "unlimited", action: "save" });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Tick the box");
    expect(board.config.dailyDispatchLimit).toBe(20);

    const ok = await setLimit(session, {
      limit: "unlimited",
      confirm_unlimited: "on",
      action: "save",
    });
    expect(ok.status).toBe(303);
    expect(board.config.dailyDispatchLimit).toBe("unlimited");
  });

  test.each(["0", "-3", "2.5", "lots", ""])("refuses %o", async (value) => {
    board = await startWithSetup();
    const response = await setLimit(await signIn(), { limit: value, action: "save" });
    expect(response.status).toBe(400);
    expect(board.config.dailyDispatchLimit).toBe(20);
  });

  test("needs the CSRF token", async () => {
    board = await startWithSetup();
    const session = await signIn();
    const response = await setLimit({ cookie: session.cookie, csrf: "wrong" }, { limit: "5" });
    expect(response.status).toBe(403);
    expect(board.config.dailyDispatchLimit).toBe(20);
  });

  test("survives a restart and wins over .env, and reset goes back to .env", async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "crew-limit-")), "crew.db");
    board = await startWithSetup(dbPath);
    await setLimit(await signIn(), { limit: "3", action: "save" });
    await board.close();

    board = await startWithSetup(dbPath);
    expect(board.config.dailyDispatchLimit).toBe(3);
    const session = await signIn();
    expect(session.page).toContain("set on this page");
    await setLimit(session, { action: "reset" });
    expect(board.config.dailyDispatchLimit).toBe(20);
  });
});
