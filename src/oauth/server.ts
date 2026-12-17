import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AuditSink, audit } from "../audit.js";
import type { Principal } from "../auth.js";
import type { Config, OAuthConfig } from "../config.js";
import { BodyTooLarge, readBody } from "../forms.js";
import { type OwnerGate, sameText } from "../owner-gate.js";
import { alreadyApprovedPage, approvalPage, errorPage } from "./page.js";
import {
  type AuthMethod,
  hashSecret,
  type IssuedCode,
  type OAuthClient,
  type OAuthStore,
  randomToken,
} from "./store.js";

const PENDING_MS = 10 * 60 * 1000;
/** Long enough for a connector that exchanges the code from its own backend. */
const CODE_MS = 5 * 60 * 1000;
const MAX_REDIRECT_URIS = 5;
const AUTH_METHODS: AuthMethod[] = ["none", "client_secret_post", "client_secret_basic"];
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** base64url of a SHA-256 hash, no padding: always 43 characters. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_STATE = 512;
const MAX_PENDING = 200;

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
  constructor(
    private config: Config,
    private settings: OAuthConfig,
    private store: OAuthStore,
    private gate: OwnerGate,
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

  /** Ends every sign-in of a role: stored tokens and codes not yet exchanged. */
  revokeRole(role: string): number {
    return this.store.revokeRole(role);
  }

  /** On start: tokens of bots that are gone (removed while the server was off) are deleted. */
  dropUnknownRoles(): number {
    return this.store.revokeUnknownRoles(this.roles());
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
    if (this.store.dropExpiredRequests(this.now()) >= MAX_PENDING) {
      this.sendHtml(res, 503, errorPage("Too many sign-ins waiting. Try again in a few minutes."));
      return;
    }
    const requestId = randomToken();
    this.store.savePending(requestId, {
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

  private async answerApproval(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams(await readBody(req));
    const requestId = form.get("request_id") ?? "";
    const pending = requestId ? this.store.getPending(requestId) : undefined;
    const client = pending ? this.client(pending.clientId) : undefined;
    if (!pending || !client) {
      // Logged so a failed sign-in can be explained from the server log.
      audit(this.sink, "oauth_request_unknown", { hasId: requestId !== "" });
      this.sendHtml(
        res,
        400,
        errorPage("This sign-in is not known here. It may have expired or come from an old page."),
      );
      return;
    }
    if (pending.approved) {
      audit(this.sink, "oauth_request_reused", { client: client.id });
      this.sendHtml(res, 200, alreadyApprovedPage());
      return;
    }
    if (pending.expiresAt <= this.now()) {
      this.store.deletePending(requestId);
      audit(this.sink, "oauth_request_expired", { client: client.id });
      this.sendHtml(res, 400, errorPage("This sign-in waited more than 10 minutes."));
      return;
    }
    if (form.get("action") === "deny") {
      this.store.deletePending(requestId);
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
    const gate = this.gate.check(form.get("password") ?? "");
    if (gate === "locked") {
      again(
        "Too many wrong passwords. Wait 15 minutes, then start a new connection from Grok Bot.",
      );
      return;
    }
    if (gate === "wrong") {
      audit(this.sink, "oauth_wrong_password", { client: client.id });
      again("Wrong password.");
      return;
    }
    const role = form.get("role") ?? "";
    if (!this.roles().includes(role)) {
      again("Pick a role from the list.");
      return;
    }
    this.store.markApproved(requestId);
    const code = randomToken();
    this.store.saveCode(code, {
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
  private authenticateClient(
    req: IncomingMessage,
    form: URLSearchParams,
  ): { client: OAuthClient } | { refused: string; clientId?: string } {
    let id = form.get("client_id") ?? undefined;
    let secret = form.get("client_secret") ?? undefined;
    let used: AuthMethod = secret ? "client_secret_post" : "none";
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (basic?.[1]) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const split = decoded.indexOf(":");
      if (split < 0) return { refused: "bad_basic_header" };
      try {
        id = decodeURIComponent(decoded.slice(0, split));
        secret = decodeURIComponent(decoded.slice(split + 1));
      } catch {
        return { refused: "bad_basic_header" };
      }
      used = "client_secret_basic";
    }
    const client = this.client(id ?? "");
    if (!client) return { refused: "unknown_client" };
    const clientId = client.id;
    // A public client has no secret: PKCE is what protects its code. Some connectors still send
    // a Basic header with an empty secret, or whatever was typed in a "client secret" field, so
    // for a public client the way it sends (or doesn't send) a secret doesn't matter.
    if (client.secretHash === null) return { client };
    // A confidential client must send its secret the way it registered.
    if (used !== client.authMethod) return { refused: "wrong_auth_method", clientId };
    if (!secret || !sameText(hashSecret(secret), client.secretHash)) {
      return { refused: "wrong_secret", clientId };
    }
    return { client };
  }

  /** Every refused /token call is logged with a reason, never with the code or a secret. */
  private refuseToken(
    res: ServerResponse,
    status: number,
    error: string,
    description: string,
    fields: { reason: string; client: string; grant: string },
  ) {
    audit(this.sink, "oauth_token_refused", fields);
    oauthError(res, status, error, description);
  }

  private async token(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams(await readBody(req));
    const grant = grantName(form.get("grant_type"));
    const auth = this.authenticateClient(req, form);
    if ("refused" in auth) {
      this.refuseToken(res, 401, "invalid_client", "Unknown client or wrong client secret.", {
        reason: auth.refused,
        client: auth.clientId ?? "unknown",
        grant,
      });
      return;
    }
    const { client } = auth;
    const resource = form.get("resource");
    if (resource && resource !== this.resource) {
      this.refuseToken(res, 400, "invalid_target", "Unknown resource.", {
        reason: "wrong_resource",
        client: client.id,
        grant,
      });
      return;
    }
    if (grant === "authorization_code") {
      this.exchangeCode(res, client, form);
      return;
    }
    if (grant === "refresh_token") {
      this.refresh(res, client, form);
      return;
    }
    this.refuseToken(
      res,
      400,
      "unsupported_grant_type",
      "Use authorization_code or refresh_token.",
      {
        reason: "unsupported_grant",
        client: client.id,
        grant,
      },
    );
  }

  /** Why a code can't be used, or undefined when it can. */
  private codeProblem(
    code: IssuedCode | undefined,
    client: OAuthClient,
    form: URLSearchParams,
  ): string | undefined {
    if (!code) return "unknown_or_used_code";
    if (code.expiresAt <= this.now()) return "expired_code";
    if (code.clientId !== client.id) return "other_client";
    if (code.redirectUri !== form.get("redirect_uri")) return "redirect_mismatch";
    if (!pkceMatches(form.get("code_verifier") ?? "", code.challenge)) return "pkce_mismatch";
    if (!this.roles().includes(code.role)) return "role_removed";
    return undefined;
  }

  private exchangeCode(res: ServerResponse, client: OAuthClient, form: URLSearchParams) {
    // A code works once, even when the exchange fails.
    const code = this.store.takeCode(form.get("code") ?? "");
    const problem = this.codeProblem(code, client, form);
    if (!code || problem) {
      this.refuseToken(res, 400, "invalid_grant", "The code is wrong, used or expired.", {
        reason: problem ?? "unknown_or_used_code",
        client: client.id,
        grant: "authorization_code",
      });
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
      this.refuseToken(res, 400, "invalid_grant", "The refresh token is wrong, used or expired.", {
        reason: `refresh_${result.reason}`,
        client: client.id,
        grant: "refresh_token",
      });
      return;
    }
    audit(this.sink, "oauth_token", {
      client: client.id,
      role: result.role,
      grant: "refresh_token",
    });
    sendJson(res, 200, result.tokens);
  }
}

/** The grant type for the log: only the two we support, never what the caller typed. */
function grantName(value: string | null): string {
  return value === "authorization_code" || value === "refresh_token" ? value : "other";
}
