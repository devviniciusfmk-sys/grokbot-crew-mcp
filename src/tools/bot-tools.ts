import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { audit } from "../audit.js";
import { ok, safely, ToolError } from "../results.js";
import { OPEN_STATUSES, type Task } from "../store.js";
import type { ToolContext } from "./context.js";

const taskId = z
  .string()
  .regex(/^t_[0-9a-f]{12}$/)
  .describe("The task_id you got in the webhook or from my_tasks.");

/** What a bot sees of a task. It never sees other bots' work. */
function view(task: Task) {
  return {
    id: task.id,
    title: task.title,
    mission: task.mission,
    role: task.role,
    status: task.status,
    instructions: task.instructions,
    createdAt: task.createdAt,
  };
}

/** Bot side: tools for the Grok Bot that owns the token. */
export function registerBotTools(server: McpServer, ctx: ToolContext, botName: string) {
  const { store } = ctx;

  function ownTask(id: string): Task {
    const task = store.get(id);
    // Same message for "missing" and "someone else's", so a bot cannot probe ids.
    if (!task || task.bot !== botName) throw new ToolError(`No task ${id} for you.`);
    return task;
  }

  function openTask(id: string): Task {
    const task = ownTask(id);
    if (task.status === "cancelled")
      throw new ToolError(`Task ${id} was cancelled. Stop working on it.`);
    if (!OPEN_STATUSES.includes(task.status))
      throw new ToolError(`Task ${id} is already ${task.status}.`);
    return task;
  }

  server.registerTool(
    "my_tasks",
    {
      title: "My open tasks",
      description: "Your open tasks, oldest first. Start with the first one.",
      annotations: { title: "My open tasks", readOnlyHint: true, openWorldHint: false },
    },
    safely(() => {
      const tasks = store.list({ bot: botName, statuses: OPEN_STATUSES, limit: 50 }).reverse();
      return ok({ bot: botName, tasks: tasks.map(view) });
    }),
  );

  server.registerTool(
    "get_task",
    {
      title: "Get task",
      description: "One of your tasks, with its full instructions.",
      inputSchema: z.object({ id: taskId }),
      annotations: { title: "Get task", readOnlyHint: true, openWorldHint: false },
    },
    safely(({ id }) => ok(view(ownTask(id)))),
  );

  server.registerTool(
    "report_progress",
    {
      title: "Report progress",
      description:
        "Adds a short progress note and marks the task in progress. Call it when you start and at each big step.",
      inputSchema: z.object({ id: taskId, note: z.string().min(1).max(2000) }),
      annotations: {
        title: "Report progress",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safely(({ id, note }) => {
      const task = openTask(id);
      store.addNote(id, botName, note);
      const updated = task.status === "in_progress" ? task : store.setStatus(id, "in_progress");
      audit(ctx.audit, "task.progress", { task: id, bot: botName });
      return ok({ id, status: updated.status });
    }),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete task",
      description:
        "Finishes the task with your result. Use status failed and say why when you could not do it. After this the task is closed.",
      inputSchema: z.object({
        id: taskId,
        status: z.enum(["done", "failed"]),
        result: z.string().min(1).max(20_000),
      }),
      annotations: {
        title: "Complete task",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safely(({ id, status, result }) => {
      openTask(id);
      const updated = store.setStatus(id, status, result);
      audit(ctx.audit, "task.completed", { task: id, bot: botName, status });
      return ok({ id, status: updated.status });
    }),
  );
}
