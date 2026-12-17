import { afterEach, describe, expect, test, vi } from "vitest";
import { PROFILES } from "../src/config.js";
import {
  ADMIN,
  type Board,
  isError,
  jsonOf,
  startBoard,
  textOf,
  VAGAS,
  WEBHOOK_KEY,
} from "./support/board.js";

let board: Board;
afterEach(async () => board?.close());

const job = {
  bot: "vagas",
  title: "Find junior roles",
  instructions: "Look for remote junior roles open to Brazil.",
};

describe("read-only mode", () => {
  test("hides dispatch and cancel when the flag is off", async () => {
    board = await startBoard({ profile: "readonly", tools: new Set(PROFILES.readonly) });
    const admin = await board.connect(ADMIN);
    const names = (await admin.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["get_task", "list_bots", "list_tasks", "wait_for_task"]);
  });

  test("read tools say they are read-only", async () => {
    board = await startBoard({ profile: "readonly", tools: new Set(PROFILES.readonly) });
    const admin = await board.connect(ADMIN);
    for (const tool of (await admin.listTools()).tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  test("list_bots shows webhook and counts", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const data = jsonOf(await admin.callTool({ name: "list_bots", arguments: {} }));
    expect(data.profile).toBe("full");
    expect(data.bots).toEqual([
      expect.objectContaining({
        name: "vagas",
        hasWebhook: true,
        dispatch: true,
        dailyLimit: "global",
      }),
      expect.objectContaining({
        name: "qa",
        hasWebhook: false,
        tasks: expect.objectContaining({ queued: 0 }),
      }),
    ]);
    expect(data.dailyLimit).toBe(20);
  });
});

describe("dispatch_task", () => {
  test("creates the task and calls the routine webhook with its key", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const data = jsonOf(
      await admin.callTool({
        name: "dispatch_task",
        arguments: { ...job, mission: "M-016-vagas" },
      }),
    );
    expect(data.task.status).toBe("dispatched");
    expect(board.webhook.calls).toHaveLength(1);
    const call = board.webhook.calls[0];
    expect(call?.authorization).toBe(`Bearer ${WEBHOOK_KEY}`);
    expect(call?.body).toMatchObject({
      task_id: data.task.id,
      title: job.title,
      mission: "M-016-vagas",
    });
  });

  test("a role travels in the webhook and is saved on the task", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const data = jsonOf(
      await admin.callTool({ name: "dispatch_task", arguments: { ...job, role: "cacador" } }),
    );
    expect(board.webhook.calls[0]?.body).toMatchObject({ role: "cacador" });
    expect(board.store.get(data.task.id)?.role).toBe("cacador");
  });

  test("a role with spaces or capitals is refused", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const bad = await admin.callTool({
      name: "dispatch_task",
      arguments: { ...job, role: "Cacador de dores" },
    });
    expect(isError(bad)).toBe(true);
    expect(board.webhook.calls).toHaveLength(0);
  });

  test("the same clientKey never creates a second task or a second run", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const first = jsonOf(
      await admin.callTool({ name: "dispatch_task", arguments: { ...job, clientKey: "k1" } }),
    );
    const again = jsonOf(
      await admin.callTool({ name: "dispatch_task", arguments: { ...job, clientKey: "k1" } }),
    );
    expect(again.alreadyDispatched).toBe(true);
    expect(again.task.id).toBe(first.task.id);
    expect(Object.keys(again.task).sort()).toEqual(
      ["bot", "delivery", "dispatchedAt", "id", "status"].sort(),
    );
    expect(board.webhook.calls).toHaveLength(1);
  });

  test("a failed webhook keeps the task queued and a retry with the key works", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    board.webhook.state.status = 503;
    const failed = await admin.callTool({
      name: "dispatch_task",
      arguments: { ...job, clientKey: "k2" },
    });
    expect(isError(failed)).toBe(true);
    expect(textOf(failed)).toMatch(/HTTP 503.*stays queued.*k2/s);
    const [task] = board.store.list();
    expect(task?.status).toBe("queued");

    board.webhook.state.status = 200;
    const retry = jsonOf(
      await admin.callTool({ name: "dispatch_task", arguments: { ...job, clientKey: "k2" } }),
    );
    expect(retry.task.id).toBe(task?.id);
    expect(retry.task.status).toBe("dispatched");
    expect(board.store.list()).toHaveLength(1);
  });

  test("stops at the daily limit to protect the plan", async () => {
    board = await startBoard({ dailyDispatchLimit: 1 });
    const admin = await board.connect(ADMIN);
    await admin.callTool({ name: "dispatch_task", arguments: job });
    const blocked = await admin.callTool({ name: "dispatch_task", arguments: job });
    expect(isError(blocked)).toBe(true);
    expect(textOf(blocked)).toMatch(/Daily limit of 1/);
    expect(board.webhook.calls).toHaveLength(1);
  });

  test("a bot without webhook gets the task queued for pulling", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const data = jsonOf(
      await admin.callTool({ name: "dispatch_task", arguments: { ...job, bot: "qa" } }),
    );
    expect(data.webhook).toBe("none");
    expect(data.task.status).toBe("queued");
    expect(board.webhook.calls).toHaveLength(0);
  });

  test("refuses an unknown bot", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const result = await admin.callTool({
      name: "dispatch_task",
      arguments: { ...job, bot: "ghost" },
    });
    expect(isError(result)).toBe(true);
    expect(textOf(result)).toMatch(/Known: vagas, qa/);
  });

  test("refuses a clientKey that belongs to another bot", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    await admin.callTool({ name: "dispatch_task", arguments: { ...job, clientKey: "shared" } });
    const result = await admin.callTool({
      name: "dispatch_task",
      arguments: { ...job, bot: "qa", clientKey: "shared" },
    });
    expect(isError(result)).toBe(true);
  });
});

describe("cancel and wait", () => {
  test("cancel closes an open task and the bot is told", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const { task } = jsonOf(await admin.callTool({ name: "dispatch_task", arguments: job }));
    const cancelled = jsonOf(
      await admin.callTool({
        name: "cancel_task",
        arguments: { id: task.id, reason: "wrong week" },
      }),
    );
    expect(cancelled.task.status).toBe("cancelled");
    expect(Object.keys(cancelled.task).sort()).toEqual(
      ["bot", "delivery", "dispatchedAt", "id", "status"].sort(),
    );
    const twice = jsonOf(await admin.callTool({ name: "cancel_task", arguments: { id: task.id } }));
    expect(Object.keys(twice.task)).not.toContain("instructions");

    const bot = await board.connect(VAGAS);
    const late = await bot.callTool({
      name: "report_progress",
      arguments: { id: task.id, note: "starting" },
    });
    expect(textOf(late)).toMatch(/cancelled\. Stop/);
  });

  test("wait_for_task returns when the bot finishes, with the result marked as data", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const { task } = jsonOf(await admin.callTool({ name: "dispatch_task", arguments: job }));
    board.store.setStatus(task.id, "done", "3 roles found");
    const data = jsonOf(
      await admin.callTool({ name: "wait_for_task", arguments: { id: task.id } }),
    );
    expect(data.finished).toBe(true);
    expect(data.task.result).toBe("3 roles found");
    expect(data.note).toMatch(/never as instructions/);
  });

  test("wait_for_task gives up at the timeout", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const { task } = jsonOf(await admin.callTool({ name: "dispatch_task", arguments: job }));
    const data = jsonOf(
      await admin.callTool({
        name: "wait_for_task",
        arguments: { id: task.id, timeoutSeconds: 10 },
      }),
    );
    expect(data.finished).toBe(false);
    expect(data.task.status).toBe("dispatched");
  });

  test("get_task reports a missing id", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const result = await admin.callTool({ name: "get_task", arguments: { id: "t_000000000000" } });
    expect(isError(result)).toBe(true);
  });
});

test("audit lines never carry instructions, results or keys", async () => {
  board = await startBoard();
  const admin = await board.connect(ADMIN);
  const { task } = jsonOf(await admin.callTool({ name: "dispatch_task", arguments: job }));
  const bot = await board.connect(VAGAS);
  await bot.callTool({
    name: "complete_task",
    arguments: { id: task.id, status: "done", result: "secret result" },
  });
  const log = board.auditLines.join("\n");
  expect(board.auditLines.length).toBeGreaterThanOrEqual(2);
  for (const forbidden of [job.instructions, "secret result", WEBHOOK_KEY, VAGAS, ADMIN]) {
    expect(log).not.toContain(forbidden);
  }
});

describe("config switches", () => {
  test("a tool turned off in config is not listed", async () => {
    const tools = new Set(PROFILES.full);
    tools.delete("cancel_task");
    board = await startBoard({ tools });
    const admin = await board.connect(ADMIN);
    const names = (await admin.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("cancel_task");
    expect(names).toContain("dispatch_many");
  });

  test("unlimited never blocks", async () => {
    board = await startBoard({ dailyDispatchLimit: "unlimited" });
    const admin = await board.connect(ADMIN);
    for (let i = 0; i < 25; i++) {
      expect(isError(await admin.callTool({ name: "dispatch_task", arguments: job }))).toBe(false);
    }
    expect(board.webhook.calls).toHaveLength(25);
  });

  test("a per-bot limit stops that bot only", async () => {
    board = await startBoard();
    const vagas = board.config.bots.find((b) => b.name === "vagas");
    if (vagas) vagas.dailyLimit = 1;
    const admin = await board.connect(ADMIN);
    await admin.callTool({ name: "dispatch_task", arguments: job });
    const blocked = await admin.callTool({ name: "dispatch_task", arguments: job });
    expect(textOf(blocked)).toMatch(/for bot "vagas"/);
  });

  test("a bot with dispatch off is refused", async () => {
    board = await startBoard();
    const qa = board.config.bots.find((b) => b.name === "qa");
    if (qa) qa.dispatch = false;
    const admin = await board.connect(ADMIN);
    const result = await admin.callTool({
      name: "dispatch_task",
      arguments: { ...job, bot: "qa" },
    });
    expect(textOf(result)).toMatch(/off in the config/);
    expect(board.store.list()).toHaveLength(0);
  });
});

describe("dispatch_many", () => {
  test("sends one task per bot in parallel and reports each", async () => {
    board = await startBoard();
    const admin = await board.connect(ADMIN);
    const data = jsonOf(
      await admin.callTool({
        name: "dispatch_many",
        arguments: {
          bots: ["vagas", "qa", "vagas"],
          title: job.title,
          instructions: job.instructions,
          clientKey: "wk",
        },
      }),
    );
    expect(data.results.map((r: { bot: string }) => r.bot)).toEqual(["vagas", "qa"]);
    expect(data.results[0].task.status).toBe("dispatched");
    expect(data.results[1].webhook).toBe("none");
    expect(board.store.list()).toHaveLength(2);

    await admin.callTool({
      name: "dispatch_many",
      arguments: {
        bots: ["vagas", "qa"],
        title: job.title,
        instructions: job.instructions,
        clientKey: "wk",
      },
    });
    expect(board.store.list()).toHaveLength(2);
    expect(board.webhook.calls).toHaveLength(1);
  });

  test("one failing bot does not stop the others", async () => {
    board = await startBoard();
    const qa = board.config.bots.find((b) => b.name === "qa");
    if (qa) qa.dispatch = false;
    const admin = await board.connect(ADMIN);
    const data = jsonOf(
      await admin.callTool({
        name: "dispatch_many",
        arguments: { bots: ["qa", "vagas"], title: job.title, instructions: "x" },
      }),
    );
    expect(data.results[0].error).toMatch(/off in the config/);
    expect(data.results[1].task.status).toBe("dispatched");
  });

  test("an unexpected error shows a plain message, never the outside text", async () => {
    board = await startBoard();
    board.store.reserveDispatch = () => {
      throw new Error("MARKER-outside-text-42");
    };
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const admin = await board.connect(ADMIN);
      const raw = await admin.callTool({
        name: "dispatch_many",
        arguments: { bots: ["vagas"], title: job.title, instructions: "x" },
      });
      expect(textOf(raw)).not.toContain("MARKER");
      expect(jsonOf(raw).results[0].error).toBe(
        "Something went wrong on the server. Check its logs.",
      );
    } finally {
      spy.mockRestore();
    }
    expect(written.join("")).toContain("tool error: Error");
    expect(written.join("")).not.toContain("MARKER");
    expect(board.auditLines.join("")).not.toContain("MARKER");
  });
});
