export interface BotConfig {
  /** Short name used in tools, like "vagas" or "qa". Lowercase. */
  name: string;
  /** Token this bot sends to us as "Authorization: Bearer ...". */
  token: string;
  /** Routine webhook from Grok Bot (Routine > Webhook). Optional: without it the bot only pulls. */
  webhookUrl?: string;
  webhookKey?: string;
}

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  /** Token for the orchestrator side (Claude Code, Muse...). */
  adminToken: string;
  bots: BotConfig[];
  /** dispatch_task and cancel_task are only registered when this is true. */
  allowDispatch: boolean;
  /** Max webhook dispatches per UTC day, to protect the Grok plan usage. */
  dailyDispatchLimit: number;
  webhookTimeoutMs: number;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const BOT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const MIN_TOKEN_LENGTH = 24;

function flag(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.trim().toLowerCase());
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function requireToken(label: string, value: string | undefined): string {
  const token = value?.trim() ?? "";
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(`${label} must be set and have at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  return token;
}

/** Only https, except localhost (handy for tests and a local demo). */
export function checkWebhookUrl(label: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${label} is not a valid URL.`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new ConfigError(`${label} must use https.`);
  }
  return url.toString();
}

function envKey(name: string): string {
  return name.toUpperCase().replaceAll("-", "_");
}

function loadBot(name: string, env: NodeJS.ProcessEnv): BotConfig {
  if (!BOT_NAME.test(name)) {
    throw new ConfigError(`Bot name "${name}" must be lowercase letters, numbers or dashes.`);
  }
  const prefix = `GROKBOT_CREW_BOT_${envKey(name)}`;
  const bot: BotConfig = { name, token: requireToken(`${prefix}_TOKEN`, env[`${prefix}_TOKEN`]) };
  const webhookUrl = env[`${prefix}_WEBHOOK_URL`]?.trim();
  if (webhookUrl) {
    bot.webhookUrl = checkWebhookUrl(`${prefix}_WEBHOOK_URL`, webhookUrl);
    bot.webhookKey = requireToken(`${prefix}_WEBHOOK_KEY`, env[`${prefix}_WEBHOOK_KEY`]);
  }
  return bot;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const names = (env.GROKBOT_CREW_BOTS ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) {
    throw new ConfigError('GROKBOT_CREW_BOTS is empty. List your bots, like "vagas,qa".');
  }
  if (new Set(names).size !== names.length) {
    throw new ConfigError("GROKBOT_CREW_BOTS has the same bot twice.");
  }
  const bots = names.map((name) => loadBot(name, env));
  const adminToken = requireToken("GROKBOT_CREW_ADMIN_TOKEN", env.GROKBOT_CREW_ADMIN_TOKEN);
  const tokens = new Set([adminToken, ...bots.map((bot) => bot.token)]);
  if (tokens.size !== bots.length + 1) {
    throw new ConfigError("Every bot and the admin need a different token.");
  }

  return {
    host: env.GROKBOT_CREW_HOST?.trim() || "127.0.0.1",
    port: positiveInt(env.GROKBOT_CREW_PORT, 8787),
    dbPath: env.GROKBOT_CREW_DB?.trim() || "data/crew.db",
    adminToken,
    bots,
    allowDispatch: flag(env.GROKBOT_CREW_ALLOW_DISPATCH),
    dailyDispatchLimit: positiveInt(env.GROKBOT_CREW_DAILY_LIMIT, 20),
    webhookTimeoutMs: 10_000,
  };
}
