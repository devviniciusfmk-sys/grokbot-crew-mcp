import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AuditSink, audit } from "../audit.js";
import type { Principal } from "../auth.js";
import type { Config, OAuthConfig } from "../config.js";
import { approvalPage, errorPage } from "./page.js";
import {
  type AuthMethod,
  hashSecret,
  type OAuthClient,
  type OAuthStore,
  randomToken,
} from "./store.js";

const PENDING_MS = 10 * 60 * 1000;
const CODE_MS = 60 * 1000;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_FORM_BYTES = 16 * 1024;
const MAX_REDIRECT_URIS = 5;
const AUTH_METHODS: AuthMethod[] = ["none", "client_secret_post", "client_secret_basic"];
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** base64url of a SHA-256 hash, no padding: always 43 characters. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_STATE = 512;
const MAX_PENDING = 200;

/** An /authorize request waiting for the owner to approve it. */
interface Pending {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string | undefined;
  expiresAt: number;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  role: string;
  expiresAt: number;
}

class BodyTooLarge extends Error {
  override name = "BodyTooLarge";
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sameText(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) return false;
  return sameText(createHash("sha256").update(verifier).digest("base64url"), challenge);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function oauthError(res: ServerResponse, status: number, error: string, description: string) {
  sendJson(res, status, { error, error_description: description });
}

/**
 * OAuth 2.1 for the MCP connector: discovery, dynamic client registration,
 * an approval page with the owner password, PKCE, and rotating refresh tokens.
 * The token we hand out maps to one role on the board: admin or one bot.
 */
export class OAuthServer {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, IssuedCode>();
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(
    private config: Config,
    private settings: OAuthConfig,
    private store: OAuthStore,
    private sink: AuditSink,
    private now: () => number = Date.now,
  ) {}

  /** Registered clients, plus the fixed one from the config (re-created if cleanup removed it). */
  private client(id: string): OAuthClient | undefined {
    if (id && id === this.settings.staticClientId) this.store.ensureStaticClient(id);
    return id ? this.store.getClient(id) : undefined;
  }

  private isStatic(client: OAuthClient): boolean {
    return client.id === this.settings.staticClientId;
  }

  /**
   * The redirect must be on the owner's allow list, exactly. A registered client must also
   * have registered it. Without this, anyone could send the owner a real approval link
   * that returns the code to their own site.
   */
  private redirectFits(client: OAuthClient, uri: string): boolean {
    if (!this.settings.redirectAllow.includes(uri)) return false;
    return this.isStatic(client) || client.redirectUris.includes(uri);
  }

  get issuer(): string {
    return this.settings.publicUrl;
  }

  get resource(): string {
    return `${this.settings.publicUrl}/mcp`;
  }

  get resourceMetadataUrl(): string {
    return `${this.settings.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  }

  /** Header for a 401 on /mcp, so the client knows where to sign in. */
  challenge(): string {
    return `Bearer resource_metadata="${this.resourceMetadataUrl}"`;
  }

  roles(): string[] {
    return ["admin", ...this.config.bots.map((bot) => `bot:${bot.name}`)];
  }

  /** Who holds this OAuth access token. A bot removed from the config loses access. */
  principalFor(token: string | undefined): Principal | undefined {
    if (!token) return undefined;
    const role = this.store.roleForAccessToken(token);
    if (role === "admin") return { kind: "admin" };
    const bot = role?.startsWith("bot:") ? role.slice(4) : undefined;
    if (bot && this.config.bots.some((item) => item.name === bot)) return { kind: "bot", bot };
    return undefined;
  }

  /** Answers the OAuth routes. Returns false for any other path. */
  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const method = req.method ?? "GET";
    try {
      if (method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
        sendJson(res, 200, {
          resource: this.resource,
          authorization_servers: [this.issuer],
          bearer_methods_supported: ["header"],
          resource_name: "grokbot-crew",
        });
        return true;
      }
      if (method === "GET" && path === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, this.metadata());
        return true;
      }
      if (path === "/register" && method === "POST" && this.settings.allowDcr) {
        await this.register(req, res);
        return true;
      }
      if (path === "/authorize" && method === "GET") {
        this.showApproval(req, res);
        return true;
      }
      if (path === "/authorize" && method === "POST") {
        await this.answerApproval(req, res);
        return true;
      }
      if (path === "/token" && method === "POST") {
        await this.token(req, res);
        return true;
      }
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        oauthError(res, 413, "invalid_request", "Request body is too large.");
        return true;
      }
      throw error;
    }
    return false;
  }

  private metadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      ...(this.settings.allowDcr ? { registration_endpoint: `${this.issuer}/register` } : {}),
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: AUTH_METHODS,
      authorization_response_iss_parameter_supported: true,
    };
  }

  private redirectUriAllowed(raw: unknown): raw is string {
    return typeof raw === "string" && this.settings.redirectAllow.includes(raw);
  }

  /** Origin and path only, so a refused address can be added to the allow list. */
  private refusedRedirect(clientId: string, raw: string): string {
    let shown = "(not a URL)";
    try {
      const url = new URL(raw);
      shown = `${url.origin}${url.pathname}`;
    } catch {}
    audit(this.sink, "oauth_redirect_refused", { client: clientId, redirect: shown });
    return shown;
  }

  private async register(req: IncomingMessage, res: ServerResponse) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch (error) {
      if (error instanceof BodyTooLarge) throw error;
      oauthError(res, 400, "invalid_client_metadata", "Body must be JSON.");
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      oauthError(res, 400, "invalid_client_metadata", "Body must be a JSON object.");
      return;
    }
    const body = parsed as Record<string, unknown>;
    const uris = body.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every((uri) => this.redirectUriAllowed(uri))
    ) {
      oauthError(
        res,
        400,
        "invalid_redirect_uri",
        "redirect_uris must list 1 to 5 addresses from the owner's allow list.",
      );
      return;
    }
    const method = (body.token_endpoint_auth_method ?? "client_secret_basic") as AuthMethod;
    if (!AUTH_METHODS.includes(method)) {
      oauthError(res, 400, "invalid_client_metadata", "Unsupported token_endpoint_auth_method.");
      return;
    }
    const name = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : null;
    const created = this.store.registerClient({ name, redirectUris: uris, authMethod: method });
    if (!created) {
      oauthError(res, 400, "invalid_client_metadata", "Too many registered clients.");
      return;
    }
    const { client, secret } = created;
    audit(this.sink, "oauth_client_registered", { client: client.id, auth: method });
    sendJson(res, 201, {
      client_id: client.id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: client.createdAt,
      client_name: client.name ?? undefined,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  private sendHtml(res: ServerResponse, status: number, html: string, redirectOrigin?: string) {
    const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'";
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    res.end(html);
  }

  private redirect(
    res: ServerResponse,
    redirectUri: string,
    params: Record<string, string | undefined>,
  ) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    url.searchParams.set("iss", this.issuer);
    res.writeHead(302, { Location: url.toString(), "Cache-Control": "no-store" });
    res.end();
  }

  private showApproval(req: IncomingMessage, res: ServerResponse) {
    const query = new URL(req.url ?? "/", this.issuer).searchParams;
    const client = this.client(query.get("client_id") ?? "");
    if (!client) {
      this.sendHtml(res, 400, errorPage("This app is not registered here."));
      return;
    }
    const asked = query.get("redirect_uri");
    const redirectUri =
      asked ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!redirectUri || !this.redirectFits(client, redirectUri)) {
      // Never redirect to an address that is not on the owner's list, not even with an error.
      const shown = redirectUri ? this.refusedRedirect(client.id, redirectUri) : "(none)";
      this.sendHtml(
        res,
        400,
        errorPage(
          `This return address is not on the allow list: ${shown}. ` +
            "If it is really your client, add the exact address to GROKBOT_CREW_OAUTH_REDIRECT_ALLOW and restart.",
        ),
      );
      return;
    }
    const state = query.get("state") ?? undefined;
    if (state && state.length > MAX_STATE) {
      this.sendHtml(res, 400, errorPage("The state parameter is too long."));
      return;
    }
    const fail = (error: string, description: string) =>
      this.redirect(res, redirectUri, { error, error_description: description, state });

    if (query.get("response_type") !== "code") {
      fail("unsupported_response_type", "Only response_type=code is supported.");
      return;
    }
    const challenge = query.get("code_challenge");
    if (!challenge || !CHALLENGE.test(challenge) || query.get("code_challenge_method") !== "S256") {
      fail("invalid_request", "PKCE with S256 is required.");
      return;
    }
    const resource = query.get("resource");
    if (resource && resource !== this.resource) {
      fail("invalid_target", "Unknown resource.");
      return;
    }
    this.dropExpired();
    if (this.pending.size >= MAX_PENDING) {
      this.sendHtml(res, 503, errorPage("Too many sign-ins waiting. Try again in a few minutes."));
      return;
    }
    const requestId = randomToken();
    this.pending.set(requestId, {
      clientId: client.id,
      redirectUri,
      challenge,
      state,
      expiresAt: this.now() + PENDING_MS,
    });
    this.renderApproval(res, 200, requestId, client, redirectUri);
  }

  private renderApproval(
    res: ServerResponse,
    status: number,
    requestId: string,
    client: OAuthClient,
    redirectUri: string,
    error?: string,
  ) {
    const target = new URL(redirectUri);
    this.sendHtml(
      res,
      status,
      approvalPage({
        requestId,
        clientName: client.name ?? client.id,
        clientKind: this.isStatic(client) ? "fixed" : "registered",
        redirectTo: `${target.origin}${target.pathname}`,
        roles: this.roles(),
        ...(error ? { error } : {}),
      }),
      target.origin,
    );
  }

  /** Five wrong passwords in 15 minutes lock the page for the next 15 minutes. */
  private locked(): boolean {
    return this.now() < this.lockedUntil;
  }

  private recordFailure() {
    const now = this.now();
    this.failures = this.failures.filter((at) => at > now - LOCK_WINDOW_MS);
    this.failures.push(now);
    if (this.failures.length >= MAX_FAILURES) {
      this.lockedUntil = now + LOCK_WINDOW_MS;
      this.failures = [];
    }
  }

  private async answerApproval(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams(await readBody(req));
    const requestId = form.get("request_id") ?? "";
    const pending = this.pending.get(requestId);
    const client = pending ? this.client(pending.clientId) : undefined;
    if (!pending || !client || pending.expiresAt <= this.now()) {
      this.pending.delete(requestId);
      this.sendHtml(res, 400, errorPage("This request expired."));
      return;
    }
    if (form.get("action") === "deny") {
      this.pending.delete(requestId);
      audit(this.sink, "oauth_denied", { client: client.id });
      this.redirect(res, pending.redirectUri, {
        error: "access_denied",
        error_description: "The owner said no.",
        state: pending.state,
      });
      return;
    }
    const again = (error: string) =>
      this.renderApproval(res, 400, requestId, client, pending.redirectUri, error);
    if (this.locked()) {
      again("Too many wrong passwords. Wait 15 minutes and try again.");
      return;
    }
    if (!sameText(form.get("password") ?? "", this.settings.ownerPassword)) {
      this.recordFailure();
      audit(this.sink, "oauth_wrong_password", { client: client.id });
      again("Wrong password.");
      return;
    }
    const role = form.get("role") ?? "";
    if (!this.roles().includes(role)) {
      again("Pick a role from the list.");
      return;
    }
    this.failures = [];
    this.pending.delete(requestId);
    const code = randomToken();
    this.codes.set(hashSecret(code), {
      clientId: client.id,
      redirectUri: pending.redirectUri,
      challenge: pending.challenge,
      role,
      expiresAt: this.now() + CODE_MS,
    });
    audit(this.sink, "oauth_approved", { client: client.id, role });
    this.redirect(res, pending.redirectUri, { code, state: pending.state });
  }

  /** Basic header or client_id/client_secret in the form, checked against the stored hash. */
  private authenticateClient(req: IncomingMessage, form: URLSearchParams): OAuthClient | undefined {
    let id = form.get("client_id") ?? undefined;
    let secret = form.get("client_secret") ?? undefined;
    let used: AuthMethod = secret ? "client_secret_post" : "none";
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (basic?.[1]) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const split = decoded.indexOf(":");
      if (split < 0) return undefined;
      try {
        id = decodeURIComponent(decoded.slice(0, split));
        secret = decodeURIComponent(decoded.slice(split + 1));
      } catch {
        return undefined;
      }
      used = "client_secret_basic";
    }
    const client = this.client(id ?? "");
    // The client must send its secret the way it registered, and a public client sends none.
    if (!client || used !== client.authMethod) return undefined;
    if (client.secretHash === null) return client;
    if (!secret || !sameText(hashSecret(secret), client.secretHash)) return undefined;
    return client;
  }

  private async token(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams(await readBody(req));
    const client = this.authenticateClient(req, form);
    if (!client) {
      oauthError(res, 401, "invalid_client", "Unknown client or wrong client secret.");
      return;
    }
    const resource = form.get("resource");
    if (resource && resource !== this.resource) {
      oauthError(res, 400, "invalid_target", "Unknown resource.");
      return;
    }
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      this.exchangeCode(res, client, form);
      return;
    }
    if (grant === "refresh_token") {
      this.refresh(res, client, form);
      return;
    }
    oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  private exchangeCode(res: ServerResponse, client: OAuthClient, form: URLSearchParams) {
    const key = hashSecret(form.get("code") ?? "");
    const code = this.codes.get(key);
    // A code works once, even when the exchange fails.
    this.codes.delete(key);
    const valid =
      code &&
      code.expiresAt > this.now() &&
      code.clientId === client.id &&
      code.redirectUri === form.get("redirect_uri") &&
      pkceMatches(form.get("code_verifier") ?? "", code.challenge) &&
      this.roles().includes(code.role);
    if (!code || !valid) {
      oauthError(res, 400, "invalid_grant", "The code is wrong, used or expired.");
      return;
    }
    const tokens = this.store.issueTokens(client.id, code.role);
    audit(this.sink, "oauth_token", {
      client: client.id,
      role: code.role,
      grant: "authorization_code",
    });
    sendJson(res, 200, tokens);
  }

  private refresh(res: ServerResponse, client: OAuthClient, form: URLSearchParams) {
    const result = this.store.refresh(client.id, form.get("refresh_token") ?? "", (role) =>
      this.roles().includes(role),
    );
    if (!result.ok) {
      if (result.reason === "reused")
        audit(this.sink, "oauth_refresh_reused", { client: client.id });
      oauthError(res, 400, "invalid_grant", "The refresh token is wrong, used or expired.");
      return;
    }
    audit(this.sink, "oauth_token", {
      client: client.id,
      role: result.role,
      grant: "refresh_token",
    });
    sendJson(res, 200, result.tokens);
  }

  private dropExpired() {
    const now = this.now();
    for (const [id, item] of this.pending) if (item.expiresAt <= now) this.pending.delete(id);
    for (const [id, item] of this.codes) if (item.expiresAt <= now) this.codes.delete(id);
  }
}
