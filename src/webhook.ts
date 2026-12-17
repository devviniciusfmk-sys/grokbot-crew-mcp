import type { BotConfig } from "./config.js";
import type { Task } from "./store.js";

/**
 * sent: Grok Bot answered 200, the run was accepted (not finished).
 * failed: Grok Bot clearly did not start a run (other status, redirect, nothing listening).
 * uncertain: no clear answer (timeout, connection cut). The run may have started.
 */
export type WebhookOutcome =
  { delivery: "sent" } | { delivery: "failed" | "uncertain"; error: string };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Errors that happen before the request reaches anyone. */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ERR_INVALID_URL"]);

function errorCode(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: unknown } })?.cause;
  return typeof cause?.code === "string" ? cause.code : undefined;
}

/**
 * Starts the bot's routine. The body has the task id and title only: the bot reads the
 * instructions with get_task and its own token, so they never travel in the webhook.
 */
export async function triggerRoutine(
  bot: BotConfig,
  task: Task,
  timeoutMs: number,
  fetchImpl: FetchLike = fetch,
): Promise<WebhookOutcome> {
  if (!bot.webhookUrl || !bot.webhookKey) {
    return { delivery: "failed", error: "This bot has no routine webhook." };
  }
  const body = {
    task_id: task.id,
    title: task.title,
    mission: task.mission,
    role: task.role,
    how_to_answer:
      "Call get_task with this task_id on the grokbot-crew MCP server, then report_progress while you work and complete_task when you finish.",
  };
  try {
    const response = await fetchImpl(bot.webhookUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${bot.webhookKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 200) return { delivery: "sent" };
    if (response.status >= 300 && response.status < 400) {
      return {
        delivery: "failed",
        error: `The webhook answered with a redirect (HTTP ${response.status}). Not followed.`,
      };
    }
    return {
      delivery: "failed",
      error: `Grok Bot answered HTTP ${response.status}, so no run started.`,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return {
        delivery: "uncertain",
        error: "Grok Bot did not answer in time. The run may have started.",
      };
    }
    const code = errorCode(error);
    if (code && NOT_SENT_CODES.has(code)) {
      return { delivery: "failed", error: `Could not reach the webhook (${code}).` };
    }
    return {
      delivery: "uncertain",
      error: "The connection broke before Grok Bot answered. The run may have started.",
    };
  }
}
