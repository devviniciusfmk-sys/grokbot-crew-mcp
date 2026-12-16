import { randomUUID } from "node:crypto";
import { audit } from "./audit.js";
import type { BotConfig, Limit } from "./config.js";
import { ToolError } from "./results.js";
import type { Task } from "./store.js";
import type { ToolContext } from "./tools/context.js";
import { triggerRoutine } from "./webhook.js";

export interface DispatchInput {
  title: string;
  instructions: string;
  mission?: string | undefined;
  clientKey?: string | undefined;
}

export type DispatchResult =
  | { kind: "dispatched"; clientKey: string; task: Task }
  | { kind: "already_dispatched"; clientKey: string; task: Task }
  | { kind: "queued_no_webhook"; clientKey: string; task: Task };

function overLimit(limit: Limit | undefined, used: number): limit is number {
  return typeof limit === "number" && used >= limit;
}

export function findBot(ctx: ToolContext, name: string): BotConfig {
  const bot = ctx.config.bots.find((item) => item.name === name.trim().toLowerCase());
  if (!bot) {
    const known = ctx.config.bots.map((b) => b.name).join(", ");
    throw new ToolError(`Unknown bot "${name}". Known: ${known}.`);
  }
  return bot;
}

/**
 * Saves the task and starts the bot's routine. The same clientKey never creates
 * a second task and never calls the webhook again after a success.
 */
export async function dispatchToBot(
  ctx: ToolContext,
  bot: BotConfig,
  input: DispatchInput,
): Promise<DispatchResult> {
  const { store, config } = ctx;
  if (!bot.dispatch) {
    throw new ToolError(`Dispatch to bot "${bot.name}" is off in the config file.`);
  }
  const clientKey = input.clientKey ?? `mcp-${randomUUID()}`;
  const { task, created } = store.create({ ...input, bot: bot.name, clientKey });
  if (task.bot !== bot.name) {
    throw new ToolError(
      `clientKey ${clientKey} already belongs to task ${task.id} of bot ${task.bot}.`,
    );
  }
  if (!created && task.dispatchedAt && !task.dispatchError) {
    return { kind: "already_dispatched", clientKey, task };
  }
  if (!bot.webhookUrl) {
    audit(ctx.audit, "task.created", { task: task.id, bot: bot.name, webhook: false });
    return { kind: "queued_no_webhook", clientKey, task };
  }

  const blocked = overLimit(config.dailyDispatchLimit, store.dispatchesToday())
    ? `Daily limit of ${config.dailyDispatchLimit} dispatches reached`
    : overLimit(bot.dailyLimit, store.dispatchesToday(bot.name))
      ? `Daily limit of ${bot.dailyLimit} dispatches for bot "${bot.name}" reached`
      : undefined;
  if (blocked) {
    audit(ctx.audit, "task.dispatch_blocked", {
      task: task.id,
      bot: bot.name,
      reason: "daily_limit",
    });
    throw new ToolError(
      `${blocked}. Task ${task.id} stays queued; ask the user before raising the limit in the config.`,
    );
  }

  const outcome = await triggerRoutine(bot, task, config.webhookTimeoutMs, ctx.fetch);
  const updated = store.markDispatched(task.id, outcome.ok ? null : (outcome.error ?? "failed"));
  audit(ctx.audit, "task.dispatched", {
    task: task.id,
    bot: bot.name,
    outcome: outcome.ok ? "ok" : "error",
  });
  if (!outcome.ok) {
    throw new ToolError(
      `${outcome.error} Task ${task.id} stays queued. Retry with clientKey "${clientKey}".`,
    );
  }
  return { kind: "dispatched", clientKey, task: updated };
}
