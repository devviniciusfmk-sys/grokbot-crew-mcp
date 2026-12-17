import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AuditSink, audit } from "../audit.js";
import type { BotRegistry, PageBot } from "../bot-registry.js";
import {
  BOT_NAME,
  type BotConfig,
  type Config,
  ConfigError,
  checkWebhookUrl,
  type Limit,
  MIN_TOKEN_LENGTH,
  type OAuthConfig,
  parseLimit,
} from "../config.js";
import { BodyTooLarge, readBody } from "../forms.js";
import { type OwnerGate, sameText } from "../owner-gate.js";
import { type BotLine, dashboardPage, type FormValues, loginPage } from "./page.js";

const COOKIE = "crew_setup";
const SESSION_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 20;
const MAX_PAGE_BOTS = 50;

interface Session {
  csrf: string;
  expiresAt: number;
}

class FormError extends Error {}

/** The bot as the rest of the board sees it. A key we can't read means no webhook. */
export function toBotConfig(bot: PageBot): BotConfig {
  const config: BotConfig = { name: bot.name, dispatch: bot.dispatch, fromPage: true };
  if (bot.webhookUrl && bot.webhookKey) {
    config.webhookUrl = bot.webhookUrl;
    config.webhookKey = bot.webhookKey;
  }
  return config;
}

/**
 * Applies what the owner saved on the page: the daily limit (it wins over .env and the
 * config file, because it is the newest choice) and the bots. A name that is already in .env wins,
 * so a page bot can never take over a bot the owner set up by hand.
 */
export function loadPageSettings(config: Config, registry: BotRegistry, sink: AuditSink) {
  const limit = registry.dailyLimit();
  if (limit !== undefined) config.dailyDispatchLimit = limit;
  for (const bot of registry.list()) {
    if (config.bots.some((item) => item.name === bot.name)) {
      audit(sink, "setup_bot_skipped", { bot: bot.name, reason: "name in .env" });
      continue;
    }
    config.bots.push(toBotConfig(bot));
  }
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

/**
 * /setup: the owner signs in with the owner password and manages bots in the browser.
 * Bots from .env are shown but stay read-only here. Changes apply at once, no restart.
 */
export class SetupServer {
  private sessions = new Map<string, Session>();

  /**
   * @param baseLimit the daily limit from .env or the config file, used again on "reset".
   * @param usedToday webhook sends since midnight UTC, for all bots.
   */
  constructor(
    private config: Config,
    private settings: OAuthConfig,
    private registry: BotRegistry,
    private gate: OwnerGate,
    private sink: AuditSink,
    private baseLimit: Limit,
    private usedToday: () => number,
    private now: () => number = Date.now,
  ) {}

  /** Answers /setup routes. Returns false for any other path. */
  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path !== "/setup" && !path.startsWith("/setup/")) return false;
    const method = req.method ?? "GET";
    try {
      if (method === "GET" && path === "/setup") {
        this.show(req, res);
        return true;
      }
      if (method !== "POST") {
        this.send(res, 405, loginPage("Use the form on this page."));
        return true;
      }
      if (!this.sameOrigin(req)) {
        this.send(res, 403, loginPage("This form must be sent from this server's own page."));
        return true;
      }
      const form = new URLSearchParams(await readBody(req));
      if (path === "/setup/login") {
        this.login(res, form);
        return true;
      }
      const session = this.session(req);
      if (!session || !sameText(form.get("csrf") ?? "", session.csrf)) {
        this.send(res, 403, loginPage("Your session ended. Sign in again."));
        return true;
      }
      if (path === "/setup/bots") this.saveBot(res, form, session);
      else if (path === "/setup/bots/remove") this.removeBot(res, form, session);
      else if (path === "/setup/limit") this.saveLimit(res, form, session);
      else if (path === "/setup/logout") this.logout(req, res);
      else this.send(res, 404, loginPage("This page does not exist."));
      return true;
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        this.send(res, 413, loginPage("The form is too large."));
        return true;
      }
      throw error;
    }
  }

  private get secureCookie(): boolean {
    return this.settings.publicUrl.startsWith("https:");
  }

  /** Browsers send Origin on POST. When they do, it must be this server. */
  private sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    return origin === undefined || origin === this.settings.publicUrl;
  }

  private session(req: IncomingMessage): Session | undefined {
    const id = cookieValue(req, COOKIE);
    const session = id ? this.sessions.get(id) : undefined;
    if (!id || !session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    session.expiresAt = this.now() + SESSION_MS;
    return session;
  }

  private send(res: ServerResponse, status: number, body: string, headers = {}) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
    res.end(body);
  }

  private backToList(res: ServerResponse, query: string) {
    res.writeHead(303, { Location: `/setup?${query}`, "Cache-Control": "no-store" });
    res.end();
  }

  private show(req: IncomingMessage, res: ServerResponse) {
    const session = this.session(req);
    if (!session) {
      this.send(res, 200, loginPage());
      return;
    }
    const query = new URL(req.url ?? "/", this.settings.publicUrl).searchParams;
    const saved = query.get("saved");
    const removed = query.get("removed");
    let notice: string | undefined;
    if (query.has("limit"))
      notice = `Daily limit is now ${this.config.dailyDispatchLimit}. No restart needed.`;
    if (saved && BOT_NAME.test(saved)) notice = `Saved bot ${saved}. It works now, no restart.`;
    if (removed && BOT_NAME.test(removed)) notice = `Removed bot ${removed}.`;
    this.send(res, 200, this.dashboard(session, { ...(notice ? { notice } : {}) }));
  }

  private dashboard(
    session: Session,
    extra: { notice?: string; error?: string; form?: FormValues },
  ): string {
    const saved = new Map(this.registry.list().map((bot) => [bot.name, bot]));
    const bots: BotLine[] = this.config.bots.map((bot) => {
      const unreadable = bot.fromPage && saved.get(bot.name)?.keyUnreadable === true;
      return {
        name: bot.name,
        fromPage: bot.fromPage === true,
        webhook: unreadable ? "unreadable" : bot.webhookUrl ? "set" : "none",
        ...(bot.webhookUrl ? { webhookHost: new URL(bot.webhookUrl).origin } : {}),
        dispatch: bot.dispatch,
      };
    });
    return dashboardPage({
      csrf: session.csrf,
      bots,
      limit: {
        value: this.config.dailyDispatchLimit,
        usedToday: this.usedToday(),
        fromPage: this.registry.dailyLimit() !== undefined,
        base: this.baseLimit,
      },
      mcpUrl: `${this.settings.publicUrl}/mcp`,
      clientId: this.settings.staticClientId,
      ...extra,
    });
  }

  private login(res: ServerResponse, form: URLSearchParams) {
    const result = this.gate.check(form.get("password") ?? "");
    if (result === "locked") {
      this.send(res, 429, loginPage("Too many wrong passwords. Wait 15 minutes and try again."));
      return;
    }
    if (result === "wrong") {
      audit(this.sink, "setup_wrong_password", {});
      this.send(res, 401, loginPage("Wrong password."));
      return;
    }
    this.dropExpired();
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(id, {
      csrf: randomBytes(32).toString("base64url"),
      expiresAt: this.now() + SESSION_MS,
    });
    audit(this.sink, "setup_login", {});
    const cookie = `${COOKIE}=${id}; Path=/setup; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${this.secureCookie ? "; Secure" : ""}`;
    res.writeHead(303, { Location: "/setup", "Set-Cookie": cookie, "Cache-Control": "no-store" });
    res.end();
  }

  private logout(req: IncomingMessage, res: ServerResponse) {
    const id = cookieValue(req, COOKIE);
    if (id) this.sessions.delete(id);
    const cookie = `${COOKIE}=; Path=/setup; HttpOnly; SameSite=Strict; Max-Age=0${this.secureCookie ? "; Secure" : ""}`;
    res.writeHead(303, { Location: "/setup", "Set-Cookie": cookie, "Cache-Control": "no-store" });
    res.end();
  }

  /** Checks the form and returns what to save. Throws FormError with a message for the owner. */
  private readBotForm(form: URLSearchParams, values: FormValues) {
    const { name, webhookUrl: rawUrl } = values;
    if (!BOT_NAME.test(name)) {
      throw new FormError(
        "The name must start with a letter and use lowercase letters, numbers or dashes (max 32).",
      );
    }
    const existing = this.config.bots.find((bot) => bot.name === name);
    if (existing && !existing.fromPage) {
      throw new FormError(`Bot ${name} comes from .env. Change it there, or pick another name.`);
    }
    if (!existing && this.registry.list().length >= MAX_PAGE_BOTS) {
      throw new FormError(`This page holds up to ${MAX_PAGE_BOTS} bots.`);
    }
    let webhookUrl: string | null = null;
    if (rawUrl) {
      try {
        webhookUrl = checkWebhookUrl("The webhook URL", rawUrl);
      } catch (error) {
        if (error instanceof ConfigError) throw new FormError(`${error.message}`);
        throw error;
      }
    }
    const typedKey = (form.get("webhook_key") ?? "").trim();
    if (typedKey && !webhookUrl) throw new FormError("A webhook key needs the webhook URL too.");
    if (typedKey && typedKey.length < MIN_TOKEN_LENGTH) {
      throw new FormError(
        `The webhook key looks too short (needs ${MIN_TOKEN_LENGTH}+ characters). Copy it again from Grok Bot.`,
      );
    }
    const keptKey = this.registry.get(name)?.webhookKey ?? null;
    const webhookKey = webhookUrl ? typedKey || keptKey : null;
    if (webhookUrl && !webhookKey)
      throw new FormError("Paste the webhook key that goes with this URL.");
    return { name, webhookUrl, webhookKey, dispatch: values.dispatch, isNew: !existing };
  }

  private saveBot(res: ServerResponse, form: URLSearchParams, session: Session) {
    const values: FormValues = {
      name: (form.get("name") ?? "").trim().toLowerCase(),
      webhookUrl: (form.get("webhook_url") ?? "").trim(),
      dispatch: form.get("dispatch") === "on",
    };
    let checked: ReturnType<SetupServer["readBotForm"]>;
    try {
      checked = this.readBotForm(form, values);
    } catch (error) {
      if (!(error instanceof FormError)) throw error;
      this.send(res, 400, this.dashboard(session, { error: error.message, form: values }));
      return;
    }
    const { isNew, ...toSave } = checked;
    const saved = toBotConfig(this.registry.save(toSave));
    const index = this.config.bots.findIndex((bot) => bot.name === saved.name);
    if (index >= 0) this.config.bots[index] = saved;
    else this.config.bots.push(saved);
    audit(this.sink, isNew ? "setup_bot_added" : "setup_bot_changed", {
      bot: saved.name,
      webhook: Boolean(saved.webhookUrl),
      dispatch: saved.dispatch,
    });
    this.backToList(res, `saved=${encodeURIComponent(saved.name)}`);
  }

  private removeBot(res: ServerResponse, form: URLSearchParams, session: Session) {
    const name = (form.get("name") ?? "").trim().toLowerCase();
    const bot = this.config.bots.find((item) => item.name === name);
    if (!bot?.fromPage) {
      this.send(
        res,
        400,
        this.dashboard(session, { error: "Only bots added on this page can be removed here." }),
      );
      return;
    }
    this.registry.remove(name);
    this.config.bots.splice(this.config.bots.indexOf(bot), 1);
    audit(this.sink, "setup_bot_removed", { bot: name });
    this.backToList(res, `removed=${encodeURIComponent(name)}`);
  }

  /** A number, or "unlimited" only with the box ticked, because every send spends the Grok plan. */
  private saveLimit(res: ServerResponse, form: URLSearchParams, session: Session) {
    if (form.get("action") === "reset") {
      this.registry.setDailyLimit(undefined);
      this.config.dailyDispatchLimit = this.baseLimit;
      audit(this.sink, "setup_limit_changed", { limit: String(this.baseLimit), source: "env" });
      this.backToList(res, "limit=reset");
      return;
    }
    let limit: Limit;
    try {
      limit = parseLimit("The daily limit", form.get("limit") ?? "");
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      this.send(res, 400, this.dashboard(session, { error: error.message }));
      return;
    }
    if (limit === "unlimited" && form.get("confirm_unlimited") !== "on") {
      const error =
        'Tick the box to confirm "unlimited". With no limit, every dispatch spends your Grok plan.';
      this.send(res, 400, this.dashboard(session, { error }));
      return;
    }
    this.registry.setDailyLimit(limit);
    this.config.dailyDispatchLimit = limit;
    audit(this.sink, "setup_limit_changed", { limit: String(limit), source: "page" });
    this.backToList(res, "limit=saved");
  }

  private dropExpired() {
    const now = this.now();
    for (const [id, session] of this.sessions)
      if (session.expiresAt <= now) this.sessions.delete(id);
  }
}
