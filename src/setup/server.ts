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
const LOGIN_COOKIE = "crew_setup_login";
const SESSION_MS = 30 * 60 * 1000;
const LOGIN_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 20;
const MAX_LOGIN_FORMS = 200;
const MAX_PAGE_BOTS = 50;

/** What the setup page needs from the rest of the board. */
export interface SetupHooks {
  /** The daily limit from .env or the config file, used again on "reset". */
  baseLimit: Limit;
  /** Webhook sends since midnight UTC, for all bots. */
  usedToday: () => number;
  /** Ends every OAuth sign-in of a role, like "bot:dores". Returns tokens removed. */
  revokeRole: (role: string) => number;
}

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
  /** One-time values for the sign-in form (login CSRF), with their expiry. */
  private loginForms = new Map<string, number>();

  constructor(
    private config: Config,
    private settings: OAuthConfig,
    private registry: BotRegistry,
    private gate: OwnerGate,
    private sink: AuditSink,
    private hooks: SetupHooks,
    private now: () => number = Date.now,
  ) {}

  private get baseLimit(): Limit {
    return this.hooks.baseLimit;
  }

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
        this.showLogin(res, 405, "Use the form on this page.");
        return true;
      }
      if (!this.sameOrigin(req)) {
        this.showLogin(res, 403, "This form must be sent from this server's own page.");
        return true;
      }
      const form = new URLSearchParams(await readBody(req));
      if (path === "/setup/login") {
        this.login(req, res, form);
        return true;
      }
      const session = this.session(req);
      if (!session || !sameText(form.get("csrf") ?? "", session.csrf)) {
        this.showLogin(res, 403, "Your session ended. Sign in again.");
        return true;
      }
      if (path === "/setup/bots") this.saveBot(res, form, session);
      else if (path === "/setup/bots/remove") this.removeBot(res, form, session);
      else if (path === "/setup/limit") this.saveLimit(res, form, session);
      else if (path === "/setup/logout") this.logout(req, res);
      else this.showLogin(res, 404, "This page does not exist.");
      return true;
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        this.showLogin(res, 413, "The form is too large.");
        return true;
      }
      throw error;
    }
  }

  private get secureCookie(): boolean {
    return this.settings.publicUrl.startsWith("https:");
  }

  /**
   * Browsers send Origin on POST. When they do, it must be this server. "null" is refused too:
   * our pages use Referrer-Policy same-origin, so a real form from here sends the real origin.
   */
  private sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    return origin === undefined || origin === this.settings.publicUrl;
  }

  /** A session lasts 30 minutes from sign-in, the same as its cookie. No sliding. */
  private session(req: IncomingMessage): Session | undefined {
    const id = cookieValue(req, COOKIE);
    const session = id ? this.sessions.get(id) : undefined;
    if (!id || !session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    return session;
  }

  private cookie(name: string, value: string, ms: number): string {
    const secure = this.secureCookie ? "; Secure" : "";
    return `${name}=${value}; Path=/setup; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ms / 1000)}${secure}`;
  }

  /** The sign-in page, with a fresh one-time value in the form and in a cookie. */
  private showLogin(res: ServerResponse, status: number, error?: string) {
    const now = this.now();
    for (const [value, until] of this.loginForms) if (until <= now) this.loginForms.delete(value);
    if (this.loginForms.size >= MAX_LOGIN_FORMS) {
      const oldest = this.loginForms.keys().next().value;
      if (oldest) this.loginForms.delete(oldest);
    }
    const value = randomBytes(32).toString("base64url");
    this.loginForms.set(value, now + LOGIN_MS);
    this.send(res, status, loginPage(value, error), {
      "Set-Cookie": this.cookie(LOGIN_COOKIE, value, LOGIN_MS),
    });
  }

  /** The form value must match the cookie, be one we gave out, not expired, and not used before. */
  private takeLoginForm(req: IncomingMessage, form: URLSearchParams): boolean {
    const typed = form.get("login") ?? "";
    const fromCookie = cookieValue(req, LOGIN_COOKIE) ?? "";
    const until = this.loginForms.get(typed);
    this.loginForms.delete(typed);
    return typed !== "" && until !== undefined && until > this.now() && sameText(typed, fromCookie);
  }

  private send(res: ServerResponse, status: number, body: string, headers = {}) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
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
      this.showLogin(res, 200);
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
    this.send(res, 200, this.dashboard(session, notice ? { notice } : {}));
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
        usedToday: this.hooks.usedToday(),
        fromPage: this.registry.dailyLimit() !== undefined,
        base: this.baseLimit,
      },
      mcpUrl: `${this.settings.publicUrl}/mcp`,
      clientId: this.settings.staticClientId,
      ...extra,
    });
  }

  private login(req: IncomingMessage, res: ServerResponse, form: URLSearchParams) {
    if (!this.takeLoginForm(req, form)) {
      this.showLogin(res, 403, "This sign-in form expired. Try again.");
      return;
    }
    const result = this.gate.check(form.get("password") ?? "");
    if (result === "locked") {
      this.showLogin(res, 429, "Too many wrong passwords. Wait 15 minutes and try again.");
      return;
    }
    if (result === "wrong") {
      audit(this.sink, "setup_wrong_password", {});
      this.showLogin(res, 401, "Wrong password.");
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
    res.writeHead(303, {
      Location: "/setup",
      "Set-Cookie": [this.cookie(COOKIE, id, SESSION_MS), this.cookie(LOGIN_COOKIE, "", 0)],
      "Cache-Control": "no-store",
    });
    res.end();
  }

  private logout(req: IncomingMessage, res: ServerResponse) {
    const id = cookieValue(req, COOKIE);
    if (id) this.sessions.delete(id);
    res.writeHead(303, {
      Location: "/setup",
      "Set-Cookie": this.cookie(COOKIE, "", 0),
      "Cache-Control": "no-store",
    });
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
    // A saved key is kept only for the exact same address. A new address needs its own key,
    // so a key never goes to a destination it wasn't made for.
    const saved = this.registry.get(name);
    const keptKey = saved && saved.webhookUrl === webhookUrl ? saved.webhookKey : null;
    const webhookKey = webhookUrl ? typedKey || keptKey : null;
    if (webhookUrl && !webhookKey) {
      throw new FormError(
        saved?.webhookUrl && saved.webhookUrl !== webhookUrl
          ? "The webhook URL changed. Paste the key for the new URL too."
          : "Paste the webhook key that goes with this URL.",
      );
    }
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
      // The URL is not shown back: some providers put a secret in the path.
      const form = { ...values, webhookUrl: "" };
      this.send(res, 400, this.dashboard(session, { error: error.message, form }));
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
    // A new bot with the same name must start with no sign-ins.
    const signedOut = this.hooks.revokeRole(`bot:${name}`);
    audit(this.sink, "setup_bot_removed", { bot: name, tokensRevoked: signedOut });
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
