import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { TaskStore } from "../src/store.js";

let store: TaskStore | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
});

const input = { bot: "vagas", title: "t", instructions: "i", clientKey: "k" };

test("a fast bot that finished before the webhook returned keeps its status", () => {
  store = new TaskStore(":memory:");
  const { task } = store.create(input);
  expect(store.reserveDispatch(task.id, {})).toBeUndefined();
  store.setStatus(task.id, "done", "result");
  const after = store.finishDispatch(task.id, "sent", null);
  expect(after.status).toBe("done");
  expect(after.dispatchedAt).not.toBeNull();
});

test("counts attempts since midnight UTC only", () => {
  let now = new Date("2026-12-16T23:59:00Z");
  store = new TaskStore(":memory:", () => now);
  store.reserveDispatch(store.create(input).task.id, {});
  expect(store.dispatchesToday()).toBe(1);
  expect(store.dispatchesToday("vagas")).toBe(1);
  expect(store.dispatchesToday("qa")).toBe(0);
  now = new Date("2026-12-17T00:01:00Z");
  expect(store.dispatchesToday()).toBe(0);
  // The webhook answered after midnight: the attempt still belongs to yesterday.
  store.finishDispatch(store.list()[0]?.id as string, "sent", null);
  expect(store.dispatchesToday()).toBe(0);
});

test("a reservation blocks a second one for the same task", () => {
  store = new TaskStore(":memory:");
  const { task } = store.create(input);
  expect(store.reserveDispatch(task.id, {})).toBeUndefined();
  expect(store.reserveDispatch(task.id, {})).toEqual({ reason: "in_flight" });
  store.finishDispatch(task.id, "failed", "HTTP 500");
  expect(store.reserveDispatch(task.id, {})).toBeUndefined();
  expect(store.dispatchesToday()).toBe(2);
});

test("closed and uncertain tasks are not reserved again by accident", () => {
  store = new TaskStore(":memory:");
  const a = store.create(input).task;
  store.setStatus(a.id, "cancelled");
  expect(store.reserveDispatch(a.id, {})).toEqual({ reason: "closed", status: "cancelled" });
  const b = store.create({ ...input, clientKey: "k2" }).task;
  store.reserveDispatch(b.id, {});
  store.finishDispatch(b.id, "uncertain", "timeout");
  expect(store.reserveDispatch(b.id, {})).toEqual({ reason: "uncertain" });
  expect(store.reserveDispatch(b.id, {}, { confirmResend: true })).toBeUndefined();
});

test("opens a 0.1.0 database and adds the delivery column", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-"));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, bot TEXT NOT NULL, title TEXT NOT NULL,
    instructions TEXT NOT NULL, mission TEXT, status TEXT NOT NULL, client_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, dispatched_at TEXT, dispatch_error TEXT, result TEXT)`);
  old.exec(`INSERT INTO tasks VALUES
    ('t_sent', 'vagas', 'a', 'b', NULL, 'dispatched', 'k-sent', 'x', 'x', '2026-12-16T10:00:00Z', NULL, NULL),
    ('t_wait', 'vagas', 'a', 'b', NULL, 'queued', 'k-wait', 'x', 'x', NULL, NULL, NULL),
    ('t_nodate', 'vagas', 'a', 'b', NULL, 'dispatched', 'k-nodate', 'x', 'x', NULL, NULL, NULL)`);
  old.close();
  const upgraded = new TaskStore(path);
  expect(upgraded.get("t_sent")?.role).toBeNull();
  expect(upgraded.create({ ...input, clientKey: "k-role", role: "cacador" }).task.role).toBe(
    "cacador",
  );
  expect(upgraded.get("t_sent")?.delivery).toBe("sent");
  expect(upgraded.reserveDispatch("t_sent", {})).toEqual({ reason: "already_sent" });
  expect(upgraded.get("t_nodate")?.delivery).toBe("sent");
  expect(upgraded.reserveDispatch("t_nodate", {})).toEqual({ reason: "already_sent" });
  expect(upgraded.get("t_wait")?.delivery).toBeNull();
  expect(upgraded.reserveDispatch("t_wait", {})).toBeUndefined();
  expect(upgraded.create(input).task.delivery).toBeNull();
  upgraded.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a dispatched task with no delivery value is never reserved again", () => {
  store = new TaskStore(":memory:");
  const { task } = store.create(input);
  store.setStatus(task.id, "dispatched");
  expect(store.get(task.id)?.delivery).toBeNull();
  expect(store.reserveDispatch(task.id, {})).toEqual({ reason: "already_sent" });
});

test("list filters by bot and status and caps the limit", () => {
  store = new TaskStore(":memory:");
  store.create(input);
  store.create({ ...input, bot: "qa", clientKey: "k2" });
  expect(store.list({ bot: "qa" })).toHaveLength(1);
  expect(store.list({ statuses: ["done"] })).toHaveLength(0);
  expect(store.list({ limit: 1 })).toHaveLength(1);
});
