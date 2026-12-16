import type { BotConfig } from "./config.js";
import type { Task } from "./store.js";

export interface WebhookOutcome {
  ok: boolean;
  /** Short reason when it failed. Never includes the key. */
  error?: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Starts the bot's routine. Grok Bot answers 200 when it accepted the run,
 * not when the run is finished. The result comes back later through complete_task.
 */
export async function triggerRoutine(
  bot: BotConfig,
  task: Task,
  timeoutMs: number,
  fetchImpl: FetchLike = fetch,
): Promise<WebhookOutcome> {
  if (!bot.webhookUrl || !bot.webhookKey) {
    return {
      ok: false,
      error: "This bot has no routine webhook. It will see the task on its next my_tasks call.",
    };
  }
  const body = {
    task_id: task.id,
    title: task.title,
    mission: task.mission,
    instructions: task.instructions,
    how_to_answer:
      "Use the grokbot-crew MCP tools: report_progress while you work, complete_task when you finish.",
  };
  try {
    const response = await fetchImpl(bot.webhookUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${bot.webhookKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 200) return { ok: true };
    return { ok: false, error: `Grok Bot answered HTTP ${response.status}, so no run started.` };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return {
        ok: false,
        error: "Grok Bot did not answer in time. The run may or may not have started.",
      };
    }
    return { ok: false, error: "Could not reach the webhook URL." };
  }
}
