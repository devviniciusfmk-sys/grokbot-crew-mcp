import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

/** A daily cap on routine runs, or "unlimited" (must be written on purpose). */
export type Limit = number | "unlimited";

export const READ_TOOLS = ["list_bots", "list_tasks", "get_task", "wait_for_task"] as const;
export const WRITE_TOOLS = ["dispatch_task", "dispatch_many", "cancel_task"] as const;
export const ADMIN_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS] as const;
export type AdminTool = (typeof ADMIN_TOOLS)[number];

/** What each profile turns on. Tool switches in the config file can change it after. */
export const PROFILES = {
  readonly: [...READ_TOOLS],
  standard: [...READ_TOOLS, "dispatch_task", "dispatch_many"],
  full: [...ADMIN_TOOLS],
} as const satisfies Record<string, readonly AdminTool[]>;
export type Profile = keyof typeof PROFILES;

export const DEFAULT_CONFIG_FILE = "grokbot-crew.config.json";

export interface BotConfig {
  /** Short name used in tools, like "vagas" or "qa". Lowercase. */
  name: string;
  /** Token this bot sends to us as "Authorization: Bearer ...". Page bots have none: they sign in with OAuth. */
  token?: string;
  /** Routine webhook from Grok Bot (Routine > Webhook). Optional: without it the bot only pulls. */
  webhookUrl?: string;
  webhookKey?: string;
  /** false: dispatch_task refuses this bot. Its own tools keep working. */
  dispatch: boolean;
  /** Per-bot cap, checked on top of the global one. Undefined: only the global cap. */
  dailyLimit?: Limit;
  /** true: added on the setup page and kept in the database, not in .env. */
  fromPage?: boolean;
}

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  /** Token for the orchestrator side (Claude Code, Muse...). */
  adminToken: string;
  bots: BotConfig[];
  profile: Profile;
  /** Orchestrator tools that get registered. Bot tools are always on. */
  tools: Set<AdminTool>;
  /** Max webhook dispatches per UTC day for all bots together, to protect the Grok plan usage. */
  dailyDispatchLimit: Limit;
  /** Where the config file came from, if any. */
  configFile?: string;
  webhookTimeoutMs: number;
  /** Set: Grok Bot can connect with "Sign in" (OAuth) instead of a pasted token. */
  oauth?: OAuthConfig;
}

export interface OAuthConfig {
  /** Public https address of this server, like https://crew.example.com. No path. */
  publicUrl: string;
  /** Typed by the owner on the approval page. Never sent to Grok. */
  ownerPassword: string;
  /** Exact redirect URIs a client may use. Empty: every sign-in is refused until you add one. */
  redirectAllow: string[];
  /** Open /register (dynamic client registration). Off unless GROKBOT_CREW_OAUTH_ALLOW_DCR=1. */
  allowDcr: boolean;
  /** Fixed public client id to type in Grok Bot's "Client ID" field (PKCE, no secret). */
  staticClientId: string;
}

/** http: the normal server, for bots and the orchestrator. stdio: one local orchestrator, no tokens. */
export type Transport = "http" | "stdio";

export class ConfigError extends Error {
  override name = "ConfigError";
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
export const BOT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const MIN_TOKEN_LENGTH = 24;
export const MIN_PASSWORD_LENGTH = 16;

function flag(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.trim().toLowerCase());
}

function port(value: string | undefined): number {
  if (!value?.trim()) return 8787;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new ConfigError("GROKBOT_CREW_PORT must be a port number between 1 and 65535.");
  }
  return parsed;
}

const limitSchema = z.union([z.number().int().positive(), z.literal("unlimited")]);

const fileSchema = z
  .object({
    profile: z.enum(["readonly", "standard", "full"]).optional(),
    dailyLimit: limitSchema.optional(),
    tools: z.partialRecord(z.enum(ADMIN_TOOLS), z.boolean()).optional(),
    bots: z
      .record(
        z.string(),
        z.object({ dispatch: z.boolean().optional(), dailyLimit: limitSchema.optional() }).strict(),
      )
      .optional(),
  })
  .strict();
type FileConfig = z.infer<typeof fileSchema>;

export function parseLimit(label: string, raw: string): Limit {
  const value = raw.trim().toLowerCase();
  if (value === "unlimited") return "unlimited";
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${label} must be a whole number above 0 or "unlimited".`);
  }
  return parsed;
}

export type FileReader = (path: string) => string | undefined;

const readIfExists: FileReader = (path) =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;

function loadFile(env: NodeJS.ProcessEnv, read: FileReader): { file: FileConfig; path?: string } {
  const explicit = env.GROKBOT_CREW_CONFIG?.trim();
  const path = explicit || DEFAULT_CONFIG_FILE;
  const raw = read(path);
  if (raw === undefined) {
    if (explicit) throw new ConfigError(`Config file ${path} not found.`);
    return { file: {} };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError(`Config file ${path} is not valid JSON.`);
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "(top level)";
    throw new ConfigError(`Config file ${path}: ${where}: ${issue?.message ?? "invalid"}.`);
  }
  return { file: parsed.data, path };
}

function resolveTools(profile: Profile, switches: FileConfig["tools"]): Set<AdminTool> {
  const tools = new Set<AdminTool>(PROFILES[profile]);
  for (const [name, on] of Object.entries(switches ?? {}) as [AdminTool, boolean][]) {
    if (on) tools.add(name);
    else tools.delete(name);
  }
  return tools;
}

export function requireToken(label: string, value: string | undefined): string {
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
  if (url.username || url.password) {
    throw new ConfigError(`${label} must not have a user or password in it. Use the webhook key.`);
  }
  return url.toString();
}

function envKey(name: string): string {
  return name.toUpperCase().replaceAll("-", "_");
}

function loadBot(name: string, env: NodeJS.ProcessEnv, transport: Transport): BotConfig {
  if (!BOT_NAME.test(name)) {
    throw new ConfigError(`Bot name "${name}" must be lowercase letters, numbers or dashes.`);
  }
  const prefix = `GROKBOT_CREW_BOT_${envKey(name)}`;
  const bot: BotConfig = { name, dispatch: true };
  // Over stdio no bot connects to this process, so a missing bot token is fine there.
  if (transport === "http" || env[`${prefix}_TOKEN`]) {
    bot.token = requireToken(`${prefix}_TOKEN`, env[`${prefix}_TOKEN`]);
  }
  const webhookUrl = env[`${prefix}_WEBHOOK_URL`]?.trim();
  if (webhookUrl) {
    bot.webhookUrl = checkWebhookUrl(`${prefix}_WEBHOOK_URL`, webhookUrl);
    bot.webhookKey = requireToken(`${prefix}_WEBHOOK_KEY`, env[`${prefix}_WEBHOOK_KEY`]);
  }
  return bot;
}

/**
 * A redirect URI we can compare exactly: https (http only on localhost), no user info,
 * no query and no fragment. Returns it unchanged so the comparison stays exact.
 */
export function checkRedirectUri(label: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${label}: "${raw}" is not a valid URL.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const schemeOk = url.protocol === "https:" || (local && url.protocol === "http:");
  if (!schemeOk || url.username || url.password || url.search || url.hash) {
    throw new ConfigError(
      `${label}: "${raw}" must be https, with no user info, query or fragment.`,
    );
  }
  return raw;
}

function loadOAuth(env: NodeJS.ProcessEnv): OAuthConfig | undefined {
  const rawUrl = env.GROKBOT_CREW_PUBLIC_URL?.trim();
  const password = env.GROKBOT_CREW_OWNER_PASSWORD ?? "";
  if (!rawUrl && !password) return undefined;
  if (!rawUrl || !password) {
    throw new ConfigError(
      "OAuth needs both GROKBOT_CREW_PUBLIC_URL and GROKBOT_CREW_OWNER_PASSWORD (or neither).",
    );
  }
  const url = new URL(checkWebhookUrl("GROKBOT_CREW_PUBLIC_URL", rawUrl));
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new ConfigError(
      "GROKBOT_CREW_PUBLIC_URL must be only scheme and host, like https://crew.example.com.",
    );
  }
  if (password.trim().length < MIN_PASSWORD_LENGTH) {
    throw new ConfigError(
      `GROKBOT_CREW_OWNER_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters.`,
    );
  }
  const redirectAllow = (env.GROKBOT_CREW_OAUTH_REDIRECT_ALLOW ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => checkRedirectUri("GROKBOT_CREW_OAUTH_REDIRECT_ALLOW", item));
  const staticClientId = env.GROKBOT_CREW_OAUTH_CLIENT_ID?.trim() || "grokbot-crew";
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(staticClientId)) {
    throw new ConfigError(
      "GROKBOT_CREW_OAUTH_CLIENT_ID must be 3 to 64 letters, numbers, dots or dashes.",
    );
  }
  return {
    publicUrl: url.origin,
    ownerPassword: password,
    redirectAllow,
    allowDcr: flag(env.GROKBOT_CREW_OAUTH_ALLOW_DCR),
    staticClientId,
  };
}

/**
 * Secrets and bots come from env. Policy (profile, limits, switches) can also come from the config file.
 * Over stdio the caller is the local user who started the process, so tokens are not needed.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  read: FileReader = readIfExists,
  transport: Transport = "http",
): Config {
  const { file, path } = loadFile(env, read);
  const names = (env.GROKBOT_CREW_BOTS ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const oauth = loadOAuth(env);
  // With OAuth on, bots can be added later on the setup page, so the list may start empty.
  if (names.length === 0 && !oauth && transport === "http") {
    throw new ConfigError('GROKBOT_CREW_BOTS is empty. List your bots, like "vagas,qa".');
  }
  if (new Set(names).size !== names.length) {
    throw new ConfigError("GROKBOT_CREW_BOTS has the same bot twice.");
  }
  const bots = names.map((name) => loadBot(name, env, transport));
  for (const name of Object.keys(file.bots ?? {})) {
    if (!names.includes(name)) {
      throw new ConfigError(`Config file names bot "${name}", but it is not in GROKBOT_CREW_BOTS.`);
    }
  }
  for (const bot of bots) {
    const override = file.bots?.[bot.name];
    if (override?.dispatch === false) bot.dispatch = false;
    if (override?.dailyLimit !== undefined) bot.dailyLimit = override.dailyLimit;
  }
  const adminToken =
    transport === "stdio" && !env.GROKBOT_CREW_ADMIN_TOKEN
      ? ""
      : requireToken("GROKBOT_CREW_ADMIN_TOKEN", env.GROKBOT_CREW_ADMIN_TOKEN);
  const given = [adminToken, ...bots.map((bot) => bot.token)].filter(Boolean);
  if (new Set(given).size !== given.length) {
    throw new ConfigError("Every bot and the admin need a different token.");
  }

  const envProfile = env.GROKBOT_CREW_PROFILE?.trim().toLowerCase();
  if (envProfile && !(envProfile in PROFILES)) {
    throw new ConfigError("GROKBOT_CREW_PROFILE must be readonly, standard or full.");
  }
  // Order: env profile, then the file, then the old ALLOW_DISPATCH switch. Default stays read-only.
  const profile: Profile =
    (envProfile as Profile | undefined) ??
    file.profile ??
    (flag(env.GROKBOT_CREW_ALLOW_DISPATCH) ? "standard" : "readonly");

  return {
    host: env.GROKBOT_CREW_HOST?.trim() || "127.0.0.1",
    port: port(env.GROKBOT_CREW_PORT),
    dbPath: env.GROKBOT_CREW_DB?.trim() || "data/crew.db",
    adminToken,
    bots,
    profile,
    tools: resolveTools(profile, file.tools),
    dailyDispatchLimit: env.GROKBOT_CREW_DAILY_LIMIT?.trim()
      ? parseLimit("GROKBOT_CREW_DAILY_LIMIT", env.GROKBOT_CREW_DAILY_LIMIT)
      : (file.dailyLimit ?? 20),
    configFile: path,
    webhookTimeoutMs: 10_000,
    oauth,
  };
}
