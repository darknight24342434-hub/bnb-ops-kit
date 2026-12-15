import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { reconcileReviewWorkItemHygiene } from "../src/replyAuthority";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

it("quarantines operational rows without rejection or deletion, including after archive retention", async () => {
  const captured: { sql: string; args: any[] }[] = [];
  const fake = {
    prepare(sql: string) {
      const statement = { sql, args: [] as any[],
        bind(...args: any[]) { this.args = args; return this; },
        async first() { return null; },
        async run() { captured.push(this); return { meta: { changes: 0 } }; }
      };
      return statement;
    },
    async batch(statements: any[]) { return Promise.all(statements.map((s) => s.run())); }
  };
  await reconcileReviewWorkItemHygiene(fake as unknown as D1Database, new Date("2026-11-01T09:00:00Z"), "Cops");
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE reply_review_items (
      id TEXT PRIMARY KEY, conversation_id TEXT, source_message_id TEXT, source_text TEXT,
      draft_text TEXT, draft_kind TEXT, status TEXT, decision TEXT, decided_by TEXT, decided_at TEXT,
      sent_at TEXT, line_status INTEGER, blocked_reason TEXT, final_text TEXT, annotation TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE reply_review_items_archive AS SELECT '' reset_id, '' archived_at, * FROM reply_review_items;
    CREATE TABLE console_shadow_messages (id TEXT, nickname TEXT, chat_id TEXT, direction TEXT, sender_class TEXT CHECK (sender_class IN ('guest','ours','platform_auto','owner_manual','unclassified')), text TEXT);
    CREATE TABLE there_inbox (id TEXT, target TEXT, status TEXT, source_type TEXT, last_error TEXT, updated_at TEXT);
  `);
  for (const status of ["pending", "approved", "sent"]) {
    db.prepare("INSERT INTO reply_review_items (id,conversation_id,draft_kind,status,source_text,draft_text,final_text,decision,sent_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(status, "Cops", "there_bridge_reply", status, "source", "draft", "final", "owner decision", status === "sent" ? "earlier" : null);
  }
  db.exec("INSERT INTO there_inbox VALUES ('pending','Cops','pending','user',NULL,NULL)");
  db.exec("INSERT INTO console_shadow_messages VALUES ('old',NULL,'Cops','guest','guest','original evidence')");
  db.exec("INSERT INTO console_shadow_messages VALUES ('customer',NULL,'Uguest','guest','guest','customer evidence')");
  for (const statement of captured.slice(0, 3)) db.prepare(statement.sql).run(...statement.args);
  expect(db.prepare("SELECT sender_class,text FROM console_shadow_messages WHERE id='old'").get())
    .toEqual({ sender_class: 'unclassified', text: 'original evidence' });
  expect(db.prepare("SELECT sender_class FROM console_shadow_messages WHERE id='customer'").get()?.sender_class).toBe('guest');
  expect(db.prepare("SELECT status,draft_kind,source_text,draft_text,final_text,decision FROM reply_review_items WHERE id='pending'").get())
    .toEqual({ status: "pending", draft_kind: "internal_group_hold", source_text: "source", draft_text: "draft", final_text: "final", decision: "owner decision" });
  expect(db.prepare("SELECT status,draft_kind FROM reply_review_items WHERE id='approved'").get())
    .toEqual({ status: "approved", draft_kind: "internal_group_hold" });
  expect(db.prepare("SELECT status,draft_kind FROM reply_review_items WHERE id='sent'").get())
    .toEqual({ status: "sent", draft_kind: "there_bridge_reply" });
  expect(db.prepare("SELECT status,source_type FROM there_inbox").get()).toEqual({ status: "pending", source_type: "group" });
  db.exec("UPDATE reply_review_items SET updated_at='2026-01-01T00:00:00Z'");
  const archive = captured.filter((s) => /INSERT OR IGNORE INTO reply_review_items_archive|DELETE FROM reply_review_items/.test(s.sql));
  expect(archive).toHaveLength(2);
  for (const statement of archive) db.prepare(statement.sql).run(...statement.args);
  expect(db.prepare("SELECT COUNT(*) n FROM reply_review_items").get()?.n).toBe(3);
  expect(db.prepare("SELECT COUNT(*) n FROM reply_review_items_archive").get()?.n).toBe(0);
  db.close();
});
