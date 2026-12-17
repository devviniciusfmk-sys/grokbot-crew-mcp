import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const TASK_STATUSES = [
  "queued",
  "dispatched",
  "in_progress",
  "done",
  "failed",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** A task in one of these can still be picked up or changed by its bot. */
export const OPEN_STATUSES: TaskStatus[] = ["queued", "dispatched", "in_progress"];

export interface Task {
  id: string;
  bot: string;
  title: string;
  instructions: string;
  mission: string | null;
  /** What the bot should act as for this task, like "cacador". Free text, null when not set. */
  role: string | null;
  status: TaskStatus;
  clientKey: string;
  createdAt: string;
  updatedAt: string;
  dispatchedAt: string | null;
  dispatchError: string | null;
  /** null: never sent. sending: a webhook call is running. sent: Grok accepted it.
   * failed: Grok said no, safe to retry. uncertain: no clear answer, it may have started. */
  delivery: Delivery | null;
  result: string | null;
}

export type Delivery = "sending" | "sent" | "failed" | "uncertain";

/** Why a dispatch can't go out now. */
export type ReserveBlock =
  | { reason: "closed"; status: TaskStatus }
  | { reason: "already_sent" }
  | { reason: "in_flight" }
  | { reason: "uncertain" }
  | { reason: "global_limit"; limit: number }
  | { reason: "bot_limit"; limit: number };

export interface Note {
  at: string;
  author: string;
  text: string;
}

export interface NewTask {
  bot: string;
  title: string;
  instructions: string;
  mission?: string | undefined;
  role?: string | undefined;
  clientKey: string;
}

interface TaskRow {
  id: string;
  bot: string;
  title: string;
  instructions: string;
  mission: string | null;
  role: string | null;
  status: TaskStatus;
  client_key: string;
  created_at: string;
  updated_at: string;
  dispatched_at: string | null;
  dispatch_error: string | null;
  delivery: Delivery | null;
  result: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  mission TEXT,
  status TEXT NOT NULL,
  client_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dispatched_at TEXT,
  dispatch_error TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS tasks_bot_status ON tasks (bot, status);
CREATE TABLE IF NOT EXISTS notes (
  task_id TEXT NOT NULL REFERENCES tasks (id),
  at TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_task ON notes (task_id);
CREATE TABLE IF NOT EXISTS attempts (
  task_id TEXT NOT NULL REFERENCES tasks (id),
  bot TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_at ON attempts (at);
`;

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    bot: row.bot,
    title: row.title,
    instructions: row.instructions,
    mission: row.mission,
    role: row.role,
    status: row.status,
    clientKey: row.client_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dispatchedAt: row.dispatched_at,
    dispatchError: row.dispatch_error,
    delivery: row.delivery,
    result: row.result,
  };
}

export class TaskStore {
  private db: DatabaseSync;

  constructor(
    path: string,
    private now: () => Date = () => new Date(),
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * 0.1.0 databases have no delivery column. A task 0.1.0 already sent has dispatched_at,
   * so it becomes "sent" and can never go out a second time.
   */
  private migrate() {
    const columns = this.db.prepare("PRAGMA table_info(tasks)").all() as unknown as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === "role")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN role TEXT");
    }
    if (!columns.some((column) => column.name === "delivery")) {
      this.db.exec(`ALTER TABLE tasks ADD COLUMN delivery TEXT;
        UPDATE tasks SET delivery = 'sent' WHERE dispatched_at IS NOT NULL OR status = 'dispatched';`);
    }
  }

  close() {
    this.db.close();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  /** Same clientKey returns the task that already exists, so a retry never creates a twin. */
  create(input: NewTask): { task: Task; created: boolean } {
    const existing = this.findByClientKey(input.clientKey);
    if (existing) return { task: existing, created: false };
    const at = this.stamp();
    const id = `t_${randomBytes(6).toString("hex")}`;
    this.db
      .prepare(
        `INSERT INTO tasks (id, bot, title, instructions, mission, role, status, client_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(
        id,
        input.bot,
        input.title,
        input.instructions,
        input.mission ?? null,
        input.role ?? null,
        input.clientKey,
        at,
        at,
      );
    return { task: this.get(id) as Task, created: true };
  }

  get(id: string): Task | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return row ? toTask(row) : undefined;
  }

  findByClientKey(clientKey: string): Task | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE client_key = ?").get(clientKey) as
      | TaskRow
      | undefined;
    return row ? toTask(row) : undefined;
  }

  list(filter: { bot?: string; statuses?: TaskStatus[]; limit?: number } = {}): Task[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.bot) {
      where.push("bot = ?");
      params.push(filter.bot);
    }
    if (filter.statuses?.length) {
      where.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, rowid DESC LIMIT ${Math.min(filter.limit ?? 50, 200)}`;
    return (this.db.prepare(sql).all(...params) as unknown as TaskRow[]).map(toTask);
  }

  countByStatus(bot: string): Record<TaskStatus, number> {
    const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<
      TaskStatus,
      number
    >;
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM tasks WHERE bot = ? GROUP BY status")
      .all(bot) as unknown as { status: TaskStatus; n: number }[];
    for (const row of rows) counts[row.status] = row.n;
    return counts;
  }

  /** Webhook attempts since midnight UTC. Every attempt counts, failed ones too: they may have reached xAI. */
  dispatchesToday(bot?: string): number {
    const midnight = `${this.stamp().slice(0, 10)}T00:00:00.000Z`;
    const row = (
      bot
        ? this.db
            .prepare("SELECT COUNT(*) AS n FROM attempts WHERE at >= ? AND bot = ?")
            .get(midnight, bot)
        : this.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE at >= ?").get(midnight)
    ) as { n: number };
    return row.n;
  }

  /**
   * Checks the task and the limits and books one attempt, all in one transaction,
   * before any webhook call. Two calls for the same task can't both get through.
   */
  reserveDispatch(
    taskId: string,
    limits: { global?: number; bot?: number },
    options: { confirmResend?: boolean } = {},
  ): ReserveBlock | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const block = this.checkReserve(taskId, limits, options);
      if (!block) {
        const task = this.get(taskId) as Task;
        const at = this.stamp();
        this.db
          .prepare("INSERT INTO attempts (task_id, bot, at) VALUES (?, ?, ?)")
          .run(taskId, task.bot, at);
        this.db
          .prepare(
            "UPDATE tasks SET delivery = 'sending', dispatch_error = NULL, updated_at = ? WHERE id = ?",
          )
          .run(at, taskId);
      }
      this.db.exec("COMMIT");
      return block;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private checkReserve(
    taskId: string,
    limits: { global?: number; bot?: number },
    options: { confirmResend?: boolean },
  ): ReserveBlock | undefined {
    const task = this.get(taskId) as Task;
    if (!OPEN_STATUSES.includes(task.status)) return { reason: "closed", status: task.status };
    if (task.status !== "queued" || task.delivery === "sent") return { reason: "already_sent" };
    if (task.delivery === "sending") return { reason: "in_flight" };
    if (task.delivery === "uncertain" && !options.confirmResend) return { reason: "uncertain" };
    if (limits.global !== undefined && this.dispatchesToday() >= limits.global) {
      return { reason: "global_limit", limit: limits.global };
    }
    if (limits.bot !== undefined && this.dispatchesToday(task.bot) >= limits.bot) {
      return { reason: "bot_limit", limit: limits.bot };
    }
    return undefined;
  }

  /** Records how the webhook call ended. Only a queued task moves to dispatched. */
  finishDispatch(id: string, delivery: Exclude<Delivery, "sending">, error: string | null): Task {
    const at = this.stamp();
    this.db
      .prepare(
        `UPDATE tasks SET delivery = ?, dispatch_error = ?, updated_at = ?,
         dispatched_at = CASE WHEN ? = 'sent' THEN ? ELSE dispatched_at END,
         status = CASE WHEN ? = 'sent' AND status = 'queued' THEN 'dispatched' ELSE status END
         WHERE id = ?`,
      )
      .run(delivery, error, at, delivery, at, delivery, id);
    return this.get(id) as Task;
  }

  setStatus(id: string, status: TaskStatus, result?: string): Task {
    const at = this.stamp();
    this.db
      .prepare(
        "UPDATE tasks SET status = ?, result = COALESCE(?, result), updated_at = ? WHERE id = ?",
      )
      .run(status, result ?? null, at, id);
    return this.get(id) as Task;
  }

  addNote(taskId: string, author: string, text: string): Note {
    const note = { at: this.stamp(), author, text };
    this.db
      .prepare("INSERT INTO notes (task_id, at, author, text) VALUES (?, ?, ?, ?)")
      .run(taskId, note.at, note.author, note.text);
    return note;
  }

  notes(taskId: string): Note[] {
    return this.db
      .prepare("SELECT at, author, text FROM notes WHERE task_id = ? ORDER BY rowid")
      .all(taskId) as unknown as Note[];
  }
}
