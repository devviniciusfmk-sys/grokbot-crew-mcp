import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Limit } from "./config.js";

/** A bot saved from the setup page. The webhook key is kept encrypted. */
export interface PageBot {
  name: string;
  webhookUrl: string | null;
  /** null: no key saved, or it can't be read (owner password changed). */
  webhookKey: string | null;
  /** true: a key is saved but the current owner password can't open it. */
  keyUnreadable: boolean;
  dispatch: boolean;
}

export interface SavePageBot {
  name: string;
  webhookUrl: string | null;
  webhookKey: string | null;
  dispatch: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS page_bots (
  name TEXT PRIMARY KEY,
  webhook_url TEXT,
  webhook_key TEXT,
  dispatch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS page_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function boundTo(bot: string, url: string): Buffer {
  return Buffer.from(`${bot}\n${url}`, "utf8");
}

interface Row {
  name: string;
  webhook_url: string | null;
  webhook_key: string | null;
  dispatch: number;
}

/**
 * Bots the owner adds on the setup page. Same database file as the tasks, own tables.
 * The webhook key is sealed with AES-256-GCM. The key for that comes from the owner
 * password (scrypt + a random salt kept here), so a copy of the database alone
 * does not give the webhook keys away.
 */
export class BotRegistry {
  private db: DatabaseSync;
  private key: Buffer;

  constructor(
    path: string,
    ownerPassword: string,
    private now: () => number = Date.now,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.key = scryptSync(ownerPassword, this.salt(), 32);
  }

  private salt(): Buffer {
    const found = this.db.prepare("SELECT value FROM page_meta WHERE key = 'salt'").get() as
      | { value: string }
      | undefined;
    if (found) return Buffer.from(found.value, "base64");
    const salt = randomBytes(16);
    this.db
      .prepare("INSERT INTO page_meta (key, value) VALUES ('salt', ?)")
      .run(salt.toString("base64"));
    return salt;
  }

  /**
   * The key is sealed together with the bot name and the webhook URL (GCM associated data),
   * so a saved key only opens for the same bot and the same destination.
   */
  private seal(plain: string, bot: string, url: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(boundTo(bot, url));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64")).join(".");
  }

  private open(sealed: string, bot: string, url: string): string | null {
    const [iv, tag, body] = sealed.split(".").map((part) => Buffer.from(part, "base64"));
    if (!iv || !tag || !body) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(boundTo(bot, url));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  private toBot(row: Row): PageBot {
    const webhookKey =
      row.webhook_key && row.webhook_url
        ? this.open(row.webhook_key, row.name, row.webhook_url)
        : null;
    return {
      name: row.name,
      webhookUrl: row.webhook_url,
      webhookKey,
      keyUnreadable: row.webhook_key !== null && webhookKey === null,
      dispatch: row.dispatch === 1,
    };
  }

  list(): PageBot[] {
    const rows = this.db.prepare("SELECT * FROM page_bots ORDER BY name").all() as unknown as Row[];
    return rows.map((row) => this.toBot(row));
  }

  get(name: string): PageBot | undefined {
    const row = this.db.prepare("SELECT * FROM page_bots WHERE name = ?").get(name) as
      | Row
      | undefined;
    return row ? this.toBot(row) : undefined;
  }

  /** Adds the bot or replaces it. A null key with a URL means "no key". */
  save(bot: SavePageBot): PageBot {
    const at = this.now();
    this.db
      .prepare(
        `INSERT INTO page_bots (name, webhook_url, webhook_key, dispatch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET webhook_url = excluded.webhook_url,
           webhook_key = excluded.webhook_key, dispatch = excluded.dispatch,
           updated_at = excluded.updated_at`,
      )
      .run(
        bot.name,
        bot.webhookUrl,
        bot.webhookKey && bot.webhookUrl
          ? this.seal(bot.webhookKey, bot.name, bot.webhookUrl)
          : null,
        bot.dispatch ? 1 : 0,
        at,
        at,
      );
    return this.get(bot.name) as PageBot;
  }

  /** The daily limit set on the page, or undefined when the page never set one. */
  dailyLimit(): Limit | undefined {
    const row = this.db.prepare("SELECT value FROM page_meta WHERE key = 'daily_limit'").get() as
      | { value: string }
      | undefined;
    if (!row) return undefined;
    if (row.value === "unlimited") return "unlimited";
    const parsed = Number(row.value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  /** undefined clears it, so the value from .env or the config file is used again. */
  setDailyLimit(limit: Limit | undefined) {
    if (limit === undefined) {
      this.db.prepare("DELETE FROM page_meta WHERE key = 'daily_limit'").run();
      return;
    }
    this.db
      .prepare(
        "INSERT INTO page_meta (key, value) VALUES ('daily_limit', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(String(limit));
  }

  remove(name: string): boolean {
    return this.db.prepare("DELETE FROM page_bots WHERE name = ?").run(name).changes > 0;
  }

  close() {
    this.db.close();
  }
}
