import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const ACCESS_TOKEN_SECONDS = 60 * 60;
export const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
/** A client that never got a token is removed after this long. */
const UNUSED_CLIENT_SECONDS = 24 * 60 * 60;
export const MAX_CLIENTS = 100;

export type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface OAuthClient {
  id: string;
  name: string | null;
  redirectUris: string[];
  authMethod: AuthMethod;
  secretHash: string | null;
  createdAt: number;
}

export interface IssuedTokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
}

/** What a refresh token lookup found. "reused" means someone replayed an old one. */
export type RefreshResult =
  | { ok: true; tokens: IssuedTokens; role: string }
  | { ok: false; reason: "unknown" | "expired" | "reused" | "wrong_client" | "role_removed" };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT,
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL,
  secret_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS oauth_tokens_client ON oauth_tokens (client_id);
CREATE TABLE IF NOT EXISTS oauth_pending (
  id_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT,
  expires_at INTEGER NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  role TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

interface ClientRow {
  id: string;
  name: string | null;
  redirect_uris: string;
  auth_method: AuthMethod;
  secret_hash: string | null;
  created_at: number;
}

interface TokenRow {
  hash: string;
  kind: "access" | "refresh";
  client_id: string;
  role: string;
  expires_at: number;
  used: number;
}

/** An /authorize request waiting for the owner to approve it. Times in milliseconds. */
export interface PendingRequest {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string | undefined;
  expiresAt: number;
  /** true: already approved once. A second submit (double click, back button) is not a new sign-in. */
  approved?: boolean;
}

/** A code handed to the client after approval, waiting to be exchanged at /token. */
export interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  role: string;
  expiresAt: number;
}

interface PendingRow {
  client_id: string;
  redirect_uri: string;
  challenge: string;
  state: string | null;
  expires_at: number;
  approved: number;
}

/** We keep only hashes of secrets and tokens. A copy of the database gives no access. */
export function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Registered clients and issued tokens. Same database file as the tasks, own tables. */
export class OAuthStore {
  private db: DatabaseSync;

  constructor(
    path: string,
    private nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  /** Returns undefined when the board already has MAX_CLIENTS clients. */
  registerClient(input: {
    name: string | null;
    redirectUris: string[];
    authMethod: AuthMethod;
  }): { client: OAuthClient; secret?: string } | undefined {
    this.removeUnusedClients();
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get() as {
      n: number;
    };
    if (count.n >= MAX_CLIENTS) return undefined;
    const id = `c_${randomBytes(12).toString("hex")}`;
    const secret = input.authMethod === "none" ? undefined : randomToken();
    const createdAt = this.nowSeconds();
    this.db
      .prepare(
        "INSERT INTO oauth_clients (id, name, redirect_uris, auth_method, secret_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.name,
        JSON.stringify(input.redirectUris),
        input.authMethod,
        secret ? hashSecret(secret) : null,
        createdAt,
      );
    return { client: this.getClient(id) as OAuthClient, ...(secret ? { secret } : {}) };
  }

  /** The fixed public client typed into Grok Bot. Kept even with no tokens. */
  ensureStaticClient(id: string) {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, auth_method, secret_hash, created_at) VALUES (?, 'Grok Bot', '[]', 'none', NULL, ?)",
      )
      .run(id, this.nowSeconds());
  }

  getClient(id: string): OAuthClient | undefined {
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as
      | ClientRow
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      redirectUris: JSON.parse(row.redirect_uris) as string[],
      authMethod: row.auth_method,
      secretHash: row.secret_hash,
      createdAt: row.created_at,
    };
  }

  /** Who holds a live token right now: one line per client and role. */
  connections(): { clientId: string; name: string | null; role: string; until: number }[] {
    const rows = this.db
      .prepare(
        `SELECT c.id AS client_id, c.name AS name, t.role AS role, MAX(t.expires_at) AS until
         FROM oauth_tokens t JOIN oauth_clients c ON c.id = t.client_id
         WHERE t.kind = 'refresh' AND t.used = 0 AND t.expires_at > ?
         GROUP BY c.id, t.role ORDER BY c.id, t.role`,
      )
      .all(this.nowSeconds()) as unknown as {
      client_id: string;
      name: string | null;
      role: string;
      until: number;
    }[];
    return rows.map((row) => ({
      clientId: row.client_id,
      name: row.name,
      role: row.role,
      until: row.until,
    }));
  }

  /** Signs out one role of a client, or every role when role is undefined. Returns tokens removed. */
  revoke(clientId: string, role?: string): number {
    if (role) {
      return Number(
        this.db
          .prepare("DELETE FROM oauth_tokens WHERE client_id = ? AND role = ?")
          .run(clientId, role).changes,
      );
    }
    return Number(
      this.db.prepare("DELETE FROM oauth_tokens WHERE client_id = ?").run(clientId).changes,
    );
  }

  /**
   * Pending approvals and codes live in the database, not in memory, so a restart between
   * "open the approval page" and "approve" doesn't lose the sign-in. Only hashes are stored.
   */
  savePending(requestId: string, pending: PendingRequest) {
    this.db
      .prepare(
        "INSERT INTO oauth_pending (id_hash, client_id, redirect_uri, challenge, state, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        hashSecret(requestId),
        pending.clientId,
        pending.redirectUri,
        pending.challenge,
        pending.state ?? null,
        pending.expiresAt,
      );
  }

  getPending(requestId: string): PendingRequest | undefined {
    const row = this.db
      .prepare("SELECT * FROM oauth_pending WHERE id_hash = ?")
      .get(hashSecret(requestId)) as PendingRow | undefined;
    if (!row) return undefined;
    return {
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      challenge: row.challenge,
      state: row.state ?? undefined,
      expiresAt: row.expires_at,
      approved: row.approved === 1,
    };
  }

  /** Keeps the row until it expires, so a second submit can be told apart from an unknown one. */
  markApproved(requestId: string) {
    this.db
      .prepare("UPDATE oauth_pending SET approved = 1 WHERE id_hash = ?")
      .run(hashSecret(requestId));
  }

  deletePending(requestId: string) {
    this.db.prepare("DELETE FROM oauth_pending WHERE id_hash = ?").run(hashSecret(requestId));
  }

  /** Drops expired approvals and codes. Returns how many approvals are still waiting. */
  dropExpiredRequests(nowMs: number): number {
    this.db.prepare("DELETE FROM oauth_pending WHERE expires_at <= ?").run(nowMs);
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(nowMs);
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM oauth_pending WHERE approved = 0")
      .get() as { n: number };
    return row.n;
  }

  saveCode(code: string, issued: IssuedCode) {
    this.db
      .prepare(
        "INSERT INTO oauth_codes (hash, client_id, redirect_uri, challenge, role, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        hashSecret(code),
        issued.clientId,
        issued.redirectUri,
        issued.challenge,
        issued.role,
        issued.expiresAt,
      );
  }

  /** Returns the code and deletes it in the same step: a code works once, even when it fails. */
  takeCode(code: string): IssuedCode | undefined {
    const row = this.db
      .prepare("DELETE FROM oauth_codes WHERE hash = ? RETURNING *")
      .get(hashSecret(code)) as
      | {
          client_id: string;
          redirect_uri: string;
          challenge: string;
          role: string;
          expires_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      challenge: row.challenge,
      role: row.role,
      expiresAt: row.expires_at,
    };
  }

  /** Signs out every client that holds this role. Returns tokens removed. */
  revokeRole(role: string): number {
    this.db.prepare("DELETE FROM oauth_codes WHERE role = ?").run(role);
    return Number(this.db.prepare("DELETE FROM oauth_tokens WHERE role = ?").run(role).changes);
  }

  /**
   * Removes tokens for roles that no longer exist (a bot taken out while the server was off),
   * so a new bot with the same name never gets the old bot's sign-ins.
   */
  revokeUnknownRoles(known: string[]): number {
    const roles = this.db.prepare("SELECT DISTINCT role FROM oauth_tokens").all() as {
      role: string;
    }[];
    let removed = 0;
    for (const { role } of roles) if (!known.includes(role)) removed += this.revokeRole(role);
    return removed;
  }

  issueTokens(clientId: string, role: string): IssuedTokens {
    this.removeExpiredTokens();
    const now = this.nowSeconds();
    const access = randomToken();
    const refresh = randomToken();
    const insert = this.db.prepare(
      "INSERT INTO oauth_tokens (hash, kind, client_id, role, expires_at) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(hashSecret(access), "access", clientId, role, now + ACCESS_TOKEN_SECONDS);
    insert.run(hashSecret(refresh), "refresh", clientId, role, now + REFRESH_TOKEN_SECONDS);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: refresh,
    };
  }

  /** Role behind a live access token, like "admin" or "bot:vagas". */
  roleForAccessToken(token: string): string | undefined {
    const row = this.findToken(token);
    if (row?.kind !== "access" || row.expires_at <= this.nowSeconds()) return undefined;
    return row.role;
  }

  /**
   * Swaps a refresh token for a new pair. Each refresh token works once.
   * If an old one comes back, someone copied it, so that client and role lose every token.
   */
  refresh(
    clientId: string,
    token: string,
    roleStillValid: (role: string) => boolean = () => true,
  ): RefreshResult {
    const row = this.findToken(token);
    if (row?.kind !== "refresh") return { ok: false, reason: "unknown" };
    if (row.client_id !== clientId) return { ok: false, reason: "wrong_client" };
    const revokeFamily = () =>
      this.db
        .prepare("DELETE FROM oauth_tokens WHERE client_id = ? AND role = ?")
        .run(clientId, row.role);
    if (row.used) {
      revokeFamily();
      return { ok: false, reason: "reused" };
    }
    if (row.expires_at <= this.nowSeconds()) return { ok: false, reason: "expired" };
    if (!roleStillValid(row.role)) {
      revokeFamily();
      return { ok: false, reason: "role_removed" };
    }
    const marked = this.db
      .prepare("UPDATE oauth_tokens SET used = 1 WHERE hash = ? AND used = 0")
      .run(row.hash);
    // Two refreshes with the same token at once: treat the second as a replay.
    if (marked.changes === 0) {
      revokeFamily();
      return { ok: false, reason: "reused" };
    }
    return { ok: true, tokens: this.issueTokens(clientId, row.role), role: row.role };
  }

  private findToken(token: string): TokenRow | undefined {
    return this.db.prepare("SELECT * FROM oauth_tokens WHERE hash = ?").get(hashSecret(token)) as
      | TokenRow
      | undefined;
  }

  private removeExpiredTokens() {
    // Used refresh tokens stay until they expire, so a replay can still be caught.
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").run(this.nowSeconds());
  }

  private removeUnusedClients() {
    this.db
      .prepare(
        `DELETE FROM oauth_clients WHERE created_at <= ?
         AND id NOT IN (SELECT DISTINCT client_id FROM oauth_tokens)`,
      )
      .run(this.nowSeconds() - UNUSED_CLIENT_SECONDS);
  }
}
