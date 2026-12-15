import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { URL } from "node:url";
import type { DatabaseSync as SQLiteDatabase, SQLInputValue } from "node:sqlite";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

type RunResult = { success: boolean; meta: { changes: number } };

class Statement {
  private values: SQLInputValue[] = [];
  constructor(private readonly database: SQLiteDatabase, private readonly sql: string) {}
  bind(...values: SQLInputValue[]) { this.values = values; return this; }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.database.prepare(this.sql).get(...this.values) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    return { results: this.database.prepare(this.sql).all(...this.values) as T[], success: true, meta: { changes: 0 } };
  }
  async run(): Promise<RunResult> {
    const result = this.database.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

export class WorkflowD1 {
  readonly sqlite: SQLiteDatabase;
  readonly db: D1Database;
  constructor(filename = ':memory:') {
    this.sqlite = new DatabaseSync(filename);
    this.sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    if (!this.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='workflow_locks'").get()) {
    this.sqlite.exec(readFileSync(new URL("../migrations/0030_line_workflow.sql", import.meta.url), "utf8"));
    this.sqlite.exec(`
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO app_settings(key,value) VALUES ('there_auto_reply_paused','0');
      CREATE TABLE conversation_reply_states (conversation_id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE draft_inquiries (
        id TEXT PRIMARY KEY, line_user_id TEXT NOT NULL, text TEXT NOT NULL,
        matched_keyword TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL
      );
    `);
    }
    if (!this.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='guest_submissions'").get()) {
      this.sqlite.exec(readFileSync(new URL('../migrations/0031_guest_form_pilot.sql',import.meta.url),'utf8'));
    }
    let pending = Promise.resolve();
    this.db = {
      prepare: (sql: string) => new Statement(this.sqlite, sql) as unknown as D1PreparedStatement,
      batch: async (statements: D1PreparedStatement[]) => {
        const previous = pending;
        let release!: () => void;
        pending = new Promise<void>(resolve => { release = resolve; });
        await previous;
        this.sqlite.exec("BEGIN IMMEDIATE");
        try {
          const results: RunResult[] = [];
          for (const statement of statements) results.push(await statement.run() as RunResult);
          this.sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          this.sqlite.exec("ROLLBACK");
          throw error;
        } finally { release(); }
      }
    } as unknown as D1Database;
  }
  close() { this.sqlite.close(); }
}
