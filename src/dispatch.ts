import { randomUUID } from "node:crypto";
import { audit } from "./audit.js";
import type { BotConfig } from "./config.js";
import { ToolError } from "./results.js";
import type { ReserveBlock, Task } from "./store.js";
import type { ToolContext } from "./tools/context.js";
import { triggerRoutine } from "./webhook.js";

export interface DispatchInput {
  title: string;
  instructions: string;
  mission?: string | undefined;
  role?: string | undefined;
  clientKey?: string | undefined;
  /** After an uncertain delivery, send again anyway. The bot may then run twice. */
  confirmResend?: boolean | undefined;
}

/** What the orchestrator gets back: enough to follow up, nothing it already sent. */
export function summary(task: Task) {
  return {
    id: task.id,
    bot: task.bot,
    status: task.status,
    delivery: task.delivery,
    dispatchedAt: task.dispatchedAt,
  };
}

export type DispatchResult =
  | { kind: "dispatched"; clientKey: string; task: Task }
  | { kind: "already_dispatched"; clientKey: string; task: Task }
  | { kind: "queued_no_webhook"; clientKey: string; task: Task };

export function findBot(ctx: ToolContext, name: string): BotConfig {
  const bot = ctx.config.bots.find((item) => item.name === name.trim().toLowerCase());
  if (!bot) {
    const known = ctx.config.bots.map((b) => b.name).join(", ");
    throw new ToolError(`Unknown bot "${name}". Known: ${known}.`);
  }
  return bot;
}

function blockMessage(block: ReserveBlock, task: Task, clientKey: string): string {
  switch (block.reason) {
    case "closed":
      return `Task ${task.id} is ${block.status}. It will not be sent again.`;
    case "in_flight":
      return `Task ${task.id} is being sent right now. Check it with get_task.`;
    case "uncertain":
      return (
        `The last send of task ${task.id} got no clear answer, so the bot may already be working on it. ` +
        `Check with get_task or wait_for_task. To send again anyway, repeat with clientKey "${clientKey}" and confirmResend: true.`
      );
    case "global_limit":
      return `Daily limit of ${block.limit} dispatches reached. Task ${task.id} stays queued; ask the user before raising the limit in the config.`;
    case "bot_limit":
      return `Daily limit of ${block.limit} dispatches for bot "${task.bot}" reached. Task ${task.id} stays queued; ask the user before raising the limit in the config.`;
    case "already_sent":
      return `Task ${task.id} was already sent.`;
  }
}

/**
 * Saves the task, books an attempt (limits and duplicates are checked in one transaction),
 * then calls the bot's routine webhook. The same clientKey never sends again after a success.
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
  const { task } = store.create({
    bot: bot.name,
    title: input.title,
    instructions: input.instructions,
    mission: input.mission,
    role: input.role,
    clientKey,
  });
  if (task.bot !== bot.name) {
    throw new ToolError(`clientKey ${clientKey} already belongs to another bot's task.`);
  }
  if (!bot.webhookUrl) {
    audit(ctx.audit, "task.created", { task: task.id, bot: bot.name, webhook: false });
    return { kind: "queued_no_webhook", clientKey, task };
  }

  const block = store.reserveDispatch(
    task.id,
    {
      global: typeof config.dailyDispatchLimit === "number" ? config.dailyDispatchLimit : undefined,
      bot: typeof bot.dailyLimit === "number" ? bot.dailyLimit : undefined,
    },
    { confirmResend: input.confirmResend },
  );
  if (block?.reason === "already_sent") return { kind: "already_dispatched", clientKey, task };
  if (block) {
    if (block.reason.endsWith("limit")) {
      audit(ctx.audit, "task.dispatch_blocked", {
        task: task.id,
        bot: bot.name,
        reason: block.reason,
      });
    }
    throw new ToolError(blockMessage(block, task, clientKey));
  }

  const outcome = await triggerRoutine(bot, task, config.webhookTimeoutMs, ctx.fetch);
  const updated = store.finishDispatch(
    task.id,
    outcome.delivery,
    outcome.delivery === "sent" ? null : outcome.error,
  );
  audit(ctx.audit, "task.dispatched", { task: task.id, bot: bot.name, outcome: outcome.delivery });
  if (outcome.delivery === "failed") {
    throw new ToolError(
      `${outcome.error} Task ${task.id} stays queued. Retry with clientKey "${clientKey}".`,
    );
  }
  if (outcome.delivery === "uncertain") {
    throw new ToolError(
      `${outcome.error} ${blockMessage({ reason: "uncertain" }, task, clientKey)}`,
    );
  }
  return { kind: "dispatched", clientKey, task: updated };
}
