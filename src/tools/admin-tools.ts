import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { audit } from "../audit.js";
import { dispatchToBot, findBot, summary } from "../dispatch.js";
import { ok, safely, ToolError } from "../results.js";
import { OPEN_STATUSES, TASK_STATUSES, type Task } from "../store.js";
import { BOT_DATA_NOTE, type ToolContext } from "./context.js";

const MAX_WAIT_SECONDS = 600;
const taskId = z
  .string()
  .regex(/^t_[0-9a-f]{12}$/)
  .describe("Task id, like t_1a2b3c4d5e6f.");

function readOnly(title: string) {
  return { title, readOnlyHint: true, openWorldHint: false };
}

function findTask(ctx: ToolContext, id: string): Task {
  const task = ctx.store.get(id);
  if (!task) throw new ToolError(`No task with id ${id}.`);
  return task;
}

function withNotes(ctx: ToolContext, task: Task) {
  return { note: BOT_DATA_NOTE, task, notes: ctx.store.notes(task.id) };
}

/** Lets register functions skip tools the config turned off. */
export type ToolRegistrar = Pick<McpServer, "registerTool">;

/** Orchestrator side, read-only. On in every profile unless the config file turns one off. */
export function registerAdminReadTools(server: ToolRegistrar, ctx: ToolContext) {
  const { store, config } = ctx;

  server.registerTool(
    "list_bots",
    {
      title: "List bots",
      description:
        "Lists the Grok Bots this board knows, whether each has a routine webhook, and how many tasks each has by status.",
      annotations: readOnly("List bots"),
    },
    safely(() =>
      ok({
        profile: config.profile,
        tools: [...config.tools],
        dispatchesToday: store.dispatchesToday(),
        dailyLimit: config.dailyDispatchLimit,
        bots: config.bots.map((bot) => ({
          name: bot.name,
          hasWebhook: Boolean(bot.webhookUrl),
          dispatch: bot.dispatch,
          dailyLimit: bot.dailyLimit ?? "global",
          dispatchesToday: store.dispatchesToday(bot.name),
          tasks: store.countByStatus(bot.name),
        })),
      }),
    ),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List tasks",
      description: "Lists tasks, newest first. Filter by bot and status. Shows no notes.",
      inputSchema: z.object({
        bot: z.string().optional(),
        status: z.enum(TASK_STATUSES).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      annotations: readOnly("List tasks"),
    },
    safely(({ bot, status, limit }) => {
      const tasks = store.list({ bot, statuses: status ? [status] : undefined, limit });
      return ok({ note: BOT_DATA_NOTE, tasks });
    }),
  );

  server.registerTool(
    "get_task",
    {
      title: "Get task",
      description: "One task with its notes and result.",
      inputSchema: z.object({ id: taskId }),
      annotations: readOnly("Get task"),
    },
    safely(({ id }) => ok(withNotes(ctx, findTask(ctx, id)))),
  );

  server.registerTool(
    "wait_for_task",
    {
      title: "Wait for task",
      description:
        "Waits until the task is done, failed or cancelled, or the timeout ends. Checks every few seconds. Spends nothing on the Grok plan.",
      inputSchema: z.object({
        id: taskId,
        timeoutSeconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional(),
      }),
      annotations: readOnly("Wait for task"),
    },
    safely(async ({ id, timeoutSeconds }) => {
      const sleep = ctx.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
      const now = ctx.now ?? Date.now;
      const deadline = now() + (timeoutSeconds ?? 60) * 1000;
      let task = findTask(ctx, id);
      while (OPEN_STATUSES.includes(task.status) && now() < deadline) {
        await sleep(ctx.pollMs ?? 3000);
        task = findTask(ctx, id);
      }
      const finished = !OPEN_STATUSES.includes(task.status);
      return ok({ finished, ...withNotes(ctx, task) });
    }),
  );
}

const dispatchFields = {
  title: z.string().min(3).max(120),
  instructions: z.string().min(1).max(8000),
  mission: z
    .string()
    .regex(/^M-\d{3}[a-z0-9-]*$/)
    .optional()
    .describe("Mission id, like M-016-vagas-semana."),
  role: z
    .string()
    .regex(/^[a-z0-9-]{2,40}$/)
    .optional()
    .describe(
      "What the bot acts as for this task, like cacador. Lets one bot and one routine serve several jobs.",
    ),
};

/** Our own messages go back as they are. Anything else may carry outside text: name only, in the log. */
function failureText(reason: unknown): string {
  if (reason instanceof ToolError) return reason.message;
  process.stderr.write(`tool error: ${reason instanceof Error ? reason.name : "unknown"}\n`);
  return "Something went wrong on the server. Check its logs.";
}

function describeResult(result: Awaited<ReturnType<typeof dispatchToBot>>) {
  const task = summary(result.task);
  if (result.kind === "already_dispatched") {
    return { alreadyDispatched: true, clientKey: result.clientKey, task };
  }
  if (result.kind === "queued_no_webhook") {
    return {
      webhook: "none",
      message: "Task queued. The bot sees it on its next my_tasks call.",
      clientKey: result.clientKey,
      task,
    };
  }
  return { clientKey: result.clientKey, task };
}

/** Orchestrator side, writes. Only the tools the profile (or the config file) turns on. */
export function registerAdminWriteTools(server: ToolRegistrar, ctx: ToolContext) {
  const { store } = ctx;

  server.registerTool(
    "dispatch_task",
    {
      title: "Dispatch task to a bot",
      description:
        "Creates a task for a Grok Bot and starts its routine through the webhook. Each call uses the user's Grok plan, " +
        "so confirm with the user first. Reuse clientKey when retrying: the same key never creates a second task " +
        "and never sends again after a success. A failed send can be retried, and each try counts toward the daily limit.",
      inputSchema: z.object({
        bot: z.string().min(1),
        ...dispatchFields,
        clientKey: z.string().min(1).max(128).optional(),
        confirmResend: z
          .boolean()
          .optional()
          .describe(
            "Only after an uncertain send, and only if the user agrees: the bot may run twice.",
          ),
      }),
      annotations: {
        title: "Dispatch task to a bot",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    safely(async ({ bot, ...input }) =>
      ok(describeResult(await dispatchToBot(ctx, findBot(ctx, bot), input))),
    ),
  );

  server.registerTool(
    "dispatch_many",
    {
      title: "Dispatch one task to many bots",
      description:
        "Sends the same task to several bots at once, in parallel. Each bot gets its own task id. " +
        "Uses one routine run per bot. Retrying with the same clientKey skips bots that already got it.",
      inputSchema: z.object({
        bots: z.array(z.string().min(1)).min(1).max(20),
        ...dispatchFields,
        clientKey: z.string().min(1).max(100).optional(),
      }),
      annotations: {
        title: "Dispatch one task to many bots",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    safely(async ({ bots, clientKey, ...input }) => {
      const targets = [...new Set(bots.map((name) => findBot(ctx, name)))];
      const base = clientKey ?? `mcp-${Date.now().toString(36)}`;
      const results = await Promise.allSettled(
        targets.map((bot) =>
          dispatchToBot(ctx, bot, { ...input, clientKey: `${base}:${bot.name}` }),
        ),
      );
      return ok({
        clientKey: base,
        results: results.map((result, index) => ({
          bot: targets[index]?.name,
          ...(result.status === "fulfilled"
            ? describeResult(result.value)
            : { error: failureText(result.reason) }),
        })),
      });
    }),
  );

  server.registerTool(
    "cancel_task",
    {
      title: "Cancel task",
      description:
        "Marks an open task as cancelled. A bot that already started is told on its next call. It does not stop a run inside Grok Bot.",
      inputSchema: z.object({ id: taskId, reason: z.string().max(500).optional() }),
      annotations: {
        title: "Cancel task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    safely(({ id, reason }) => {
      const task = findTask(ctx, id);
      if (task.status === "cancelled") return ok({ task: summary(task) });
      if (!OPEN_STATUSES.includes(task.status)) {
        throw new ToolError(`Task ${id} is already ${task.status}.`);
      }
      if (reason) store.addNote(id, "orchestrator", reason);
      const updated = store.setStatus(id, "cancelled");
      audit(ctx.audit, "task.cancelled", { task: id, bot: task.bot });
      return ok({ task: summary(updated) });
    }),
  );
}
