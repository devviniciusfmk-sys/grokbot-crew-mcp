import { afterEach, expect, test } from "vitest";
import {
  ADMIN,
  type Board,
  isError,
  jsonOf,
  QA,
  startBoard,
  textOf,
  VAGAS,
} from "./support/board.js";

let board: Board;
afterEach(async () => board?.close());

async function seed() {
  board = await startBoard();
  const admin = await board.connect(ADMIN);
  const dispatch = async (bot: string, title: string) =>
    jsonOf(
      await admin.callTool({
        name: "dispatch_task",
        arguments: { bot, title, instructions: `do ${title}` },
      }),
    ).task;
  const vagasTask = await dispatch("vagas", "find roles");
  const qaTask = await dispatch("qa", "test the api");
  return { admin, vagasTask, qaTask };
}

test("a bot gets only bot tools", async () => {
  board = await startBoard();
  const bot = await board.connect(VAGAS);
  const names = (await bot.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual(["complete_task", "get_task", "my_tasks", "report_progress"]);
});

test("my_tasks shows only this bot's open tasks", async () => {
  const { vagasTask } = await seed();
  const bot = await board.connect(VAGAS);
  const data = jsonOf(await bot.callTool({ name: "my_tasks", arguments: {} }));
  expect(data.bot).toBe("vagas");
  expect(data.tasks.map((t: { id: string }) => t.id)).toEqual([vagasTask.id]);
  expect(data.tasks[0].instructions).toBe("do find roles");
});

test("another bot's task looks the same as a missing one", async () => {
  const { qaTask } = await seed();
  const bot = await board.connect(VAGAS);
  const result = await bot.callTool({ name: "get_task", arguments: { id: qaTask.id } });
  expect(isError(result)).toBe(true);
  expect(textOf(result)).toBe(`No task ${qaTask.id} for you.`);
  const write = await bot.callTool({
    name: "complete_task",
    arguments: { id: qaTask.id, status: "done", result: "x" },
  });
  expect(isError(write)).toBe(true);
  expect(board.store.get(qaTask.id)?.status).toBe("queued");
});

test("progress, then done, and the admin sees it all", async () => {
  const { admin, vagasTask } = await seed();
  const bot = await board.connect(VAGAS);
  const progress = jsonOf(
    await bot.callTool({
      name: "report_progress",
      arguments: { id: vagasTask.id, note: "checked 10 boards" },
    }),
  );
  expect(progress.status).toBe("in_progress");
  await bot.callTool({
    name: "complete_task",
    arguments: { id: vagasTask.id, status: "done", result: "2 roles" },
  });

  const data = jsonOf(await admin.callTool({ name: "get_task", arguments: { id: vagasTask.id } }));
  expect(data.task.status).toBe("done");
  expect(data.task.result).toBe("2 roles");
  expect(data.notes).toEqual([
    expect.objectContaining({ author: "vagas", text: "checked 10 boards" }),
  ]);

  const after = jsonOf(await bot.callTool({ name: "my_tasks", arguments: {} }));
  expect(after.tasks).toEqual([]);
});

test("a closed task cannot be completed twice", async () => {
  const { vagasTask } = await seed();
  const bot = await board.connect(VAGAS);
  await bot.callTool({
    name: "complete_task",
    arguments: { id: vagasTask.id, status: "failed", result: "site was down" },
  });
  const again = await bot.callTool({
    name: "complete_task",
    arguments: { id: vagasTask.id, status: "done", result: "ok now" },
  });
  expect(textOf(again)).toMatch(/already failed/);
  expect(board.store.get(vagasTask.id)?.result).toBe("site was down");
});

test("the bot sees the role of its task", async () => {
  board = await startBoard();
  const admin = await board.connect(ADMIN);
  const sent = jsonOf(
    await admin.callTool({
      name: "dispatch_task",
      arguments: { bot: "qa", title: "study it", instructions: "do it", role: "mecanico" },
    }),
  ).task;
  const bot = await board.connect(QA);
  const data = jsonOf(await bot.callTool({ name: "get_task", arguments: { id: sent.id } }));
  expect(data.role).toBe("mecanico");
});

test("a bot without webhook pulls its queued work", async () => {
  const { qaTask } = await seed();
  const bot = await board.connect(QA);
  const data = jsonOf(await bot.callTool({ name: "my_tasks", arguments: {} }));
  expect(data.tasks.map((t: { id: string }) => t.id)).toEqual([qaTask.id]);
});

test("rejects a malformed task id before touching the store", async () => {
  board = await startBoard();
  const bot = await board.connect(VAGAS);
  const result = await bot.callTool({ name: "get_task", arguments: { id: "../../etc" } });
  expect(isError(result)).toBe(true);
});

test("a bot can't add a note to another bot's task", async () => {
  const { qaTask } = await seed();
  const bot = await board.connect(VAGAS);
  const result = await bot.callTool({
    name: "report_progress",
    arguments: { id: qaTask.id, note: "hi" },
  });
  const missing = await bot.callTool({
    name: "report_progress",
    arguments: { id: "t_000000000000", note: "hi" },
  });
  expect(textOf(result)).toBe(`No task ${qaTask.id} for you.`);
  expect(textOf(missing)).toBe("No task t_000000000000 for you.");
  expect(board.store.notes(qaTask.id)).toEqual([]);
  expect(board.store.get(qaTask.id)?.status).toBe("queued");
});
