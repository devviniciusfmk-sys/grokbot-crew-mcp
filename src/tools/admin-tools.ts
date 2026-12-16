import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { audit } from "../audit.js";
import { ok, safely, ToolError } from "../results.js";
import { OPEN_STATUSES, TASK_STATUSES, type Task } from "../store.js";
import { triggerRoutine } from "../webhook.js";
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

/** Orchestrator side, read-only: always on for the admin token. */
export function registerAdminReadTools(server: McpServer, ctx: ToolContext) {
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
        dispatchEnabled: config.allowDispatch,
        dispatchesToday: store.dispatchesToday(),
        dailyLimit: config.dailyDispatchLimit,
        bots: config.bots.map((bot) => ({
          name: bot.name,
          hasWebhook: Boolean(bot.webhookUrl),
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

/** Orchestrator side, writes: only registered with GROKBOT_CREW_ALLOW_DISPATCH=1. */
export function registerAdminWriteTools(server: McpServer, ctx: ToolContext) {
  const { store, config } = ctx;

  server.registerTool(
    "dispatch_task",
    {
      title: "Dispatch task to a bot",
      description:
        "Creates a task for a Grok Bot and starts its routine through the webhook. Each call uses the user's Grok plan, " +
        "so confirm with the user first. Reuse clientKey when retrying: the same key never creates a second task " +
        "and never calls the webhook twice after a success.",
      inputSchema: z.object({
        bot: z.string().min(1),
        title: z.string().min(3).max(120),
        instructions: z.string().min(1).max(8000),
        mission: z
          .string()
          .regex(/^M-\d{3}[a-z0-9-]*$/)
          .optional()
          .describe("Mission id, like M-016-vagas-semana."),
        clientKey: z.string().min(1).max(128).optional(),
      }),
      annotations: {
        title: "Dispatch task to a bot",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    safely(async ({ bot: botName, title, instructions, mission, clientKey }) => {
      const bot = config.bots.find((item) => item.name === botName.trim().toLowerCase());
      if (!bot) {
        throw new ToolError(
          `Unknown bot "${botName}". Known: ${config.bots.map((b) => b.name).join(", ")}.`,
        );
      }
      const key = clientKey ?? `mcp-${randomUUID()}`;
      const { task, created } = store.create({
        bot: bot.name,
        title,
        instructions,
        mission,
        clientKey: key,
      });
      if (task.bot !== bot.name) {
        throw new ToolError(
          `clientKey ${key} already belongs to task ${task.id} of bot ${task.bot}.`,
        );
      }
      if (!created && task.dispatchedAt && !task.dispatchError) {
        return ok({ alreadyDispatched: true, task });
      }
      if (!bot.webhookUrl) {
        audit(ctx.audit, "task.created", { task: task.id, bot: bot.name, webhook: false });
        return ok({
          webhook: "none",
          message: "Task queued. The bot sees it on its next my_tasks call.",
          task,
        });
      }
      if (store.dispatchesToday() >= config.dailyDispatchLimit) {
        audit(ctx.audit, "task.dispatch_blocked", {
          task: task.id,
          bot: bot.name,
          reason: "daily_limit",
        });
        throw new ToolError(
          `Daily limit of ${config.dailyDispatchLimit} dispatches reached. Task ${task.id} stays queued; ask the user before raising GROKBOT_CREW_DAILY_LIMIT.`,
        );
      }
      const outcome = await triggerRoutine(bot, task, config.webhookTimeoutMs, ctx.fetch);
      const updated = store.markDispatched(
        task.id,
        outcome.ok ? null : (outcome.error ?? "failed"),
      );
      audit(ctx.audit, "task.dispatched", {
        task: task.id,
        bot: bot.name,
        outcome: outcome.ok ? "ok" : "error",
      });
      if (!outcome.ok) {
        throw new ToolError(
          `${outcome.error} Task ${task.id} stays queued. Retry with clientKey "${key}".`,
        );
      }
      return ok({ clientKey: key, task: updated });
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
      if (task.status === "cancelled") return ok({ task });
      if (!OPEN_STATUSES.includes(task.status)) {
        throw new ToolError(`Task ${id} is already ${task.status}.`);
      }
      if (reason) store.addNote(id, "orchestrator", reason);
      const updated = store.setStatus(id, "cancelled");
      audit(ctx.audit, "task.cancelled", { task: id, bot: task.bot });
      return ok({ task: updated });
    }),
  );
}
