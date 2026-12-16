import { afterEach, expect, test } from "vitest";
import { TaskStore } from "../src/store.js";

let store: TaskStore;
afterEach(() => store?.close());

const input = { bot: "vagas", title: "t", instructions: "i", clientKey: "k" };

test("a fast bot that finished before the webhook returned keeps its status", () => {
  store = new TaskStore(":memory:");
  const { task } = store.create(input);
  store.setStatus(task.id, "done", "result");
  const after = store.markDispatched(task.id, null);
  expect(after.status).toBe("done");
  expect(after.dispatchedAt).not.toBeNull();
});

test("counts dispatches since midnight UTC only", () => {
  let now = new Date("2026-12-16T23:59:00Z");
  store = new TaskStore(":memory:", () => now);
  store.markDispatched(store.create(input).task.id, null);
  expect(store.dispatchesToday()).toBe(1);
  now = new Date("2026-12-17T00:01:00Z");
  expect(store.dispatchesToday()).toBe(0);
});

test("list filters by bot and status and caps the limit", () => {
  store = new TaskStore(":memory:");
  store.create(input);
  store.create({ ...input, bot: "qa", clientKey: "k2" });
  expect(store.list({ bot: "qa" })).toHaveLength(1);
  expect(store.list({ statuses: ["done"] })).toHaveLength(0);
  expect(store.list({ limit: 1 })).toHaveLength(1);
});
