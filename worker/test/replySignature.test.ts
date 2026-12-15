import type { SQLInputValue } from "node:sqlite";
import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { approveReplyReviewItem, claimLineOaBrowserFallbackReviewItem,
  completeLineOaBrowserFallbackReviewItem, insertReviewItem, listReplyReviewItems,
  queueDirectReplyForLineOaBrowserFallback, sendApprovedReplyReviewItem,
  stripThereReplySignature } from "../src/replyAuthority";

class SqliteD1 {
  sql = new DatabaseSync(":memory:");
  constructor() {
    for (const file of readdirSync("migrations").filter(f => f.endsWith(".sql")).sort()) {
      this.sql.exec(readFileSync(`migrations/${file}`, "utf8"));
    }
  }
  prepare(query: string) {
    const statement = this.sql.prepare(query);
    let params: SQLInputValue[] = [];
    return {
      bind(...values: SQLInputValue[]) { params = values; return this; },
      async first() { return statement.get(...params) ?? null; },
      async all() { return { results: statement.all(...params), success: true }; },
      async run() { const result = statement.run(...params); return {success: true, meta: {changes: Number(result.changes)}}; }
    };
  }
}

describe("there signature across review and delivery using SQLite", () => {
  let storage: SqliteD1, db: D1Database;
  beforeEach(() => {
    storage = new SqliteD1(); db = storage as unknown as D1Database;
    storage.sql.exec("INSERT OR REPLACE INTO app_settings (key,value,updated_at) VALUES ('there_auto_reply_paused','0','test')");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", {status: 200})));
    const now = new Date().toISOString();
    storage.sql.prepare("INSERT INTO console_shadow_scans (run_at,ok) VALUES (?,1)").run(now);
    storage.sql.prepare("INSERT INTO console_shadow_messages (id,chat_id,msg_time,direction,text,scanned_at) VALUES ('source','Utest',?,'guest','問題',?)").run(now,now);
  });
  afterEach(() => { storage.sql.close(); vi.unstubAllGlobals(); });

  it.each(["回答", "回答\n\n— there", "回答\r\n— there\r\n\r\n— there  "])("removes only trailing legacy signatures: %s", text => {
    expect(stripThereReplySignature(text)).toBe("回答");
    expect(stripThereReplySignature(stripThereReplySignature(text))).toBe("回答");
  });

  it("keeps body mentions and does not turn an empty reply into a signature-only message", () => {
    expect(stripThereReplySignature("引用 — there，以下是回答")).toBe("引用 — there，以下是回答");
    expect(stripThereReplySignature(" \n— there")).toBe("");
  });

  it("stores internal attribution with unsigned drafts, keeps edits unsigned, and records exactly what API sent", async () => {
    const item = await insertReviewItem(db, {conversationId:"Utest", sourceMessageId:"source",
      draftText:"原始回答", draftKind:"there_bridge_reply", status:"pending"});
    expect(item.draft_text).toBe("原始回答");
    expect(item.draft_kind).toBe("there_bridge_reply");
    expect(fetch).not.toHaveBeenCalled();
    const approved = await approveReplyReviewItem(db, {id:item.id,actor:"owner",editedText:"業主修改"});
    expect(approved.draft_text).toBe("業主修改");
    const sent = await sendApprovedReplyReviewItem({DB:db,LINE_CHANNEL_ACCESS_TOKEN:"test"} as Env,db,item.id);
    expect(sent.status).toBe("sent");
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.messages).toEqual([{type:"text",text:approved.draft_text}]);
    expect(sent.final_text).toBe(approved.draft_text);
    await expect(sendApprovedReplyReviewItem({} as Env,db,item.id)).rejects.toThrow("review_item_not_approved");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("previews legacy signed pending drafts without rewriting history", async () => {
    const item = await insertReviewItem(db,{conversationId:"Utest",sourceMessageId:"source",draftText:"原稿",draftKind:"there_bridge_reply",status:"pending"});
    storage.sql.prepare("UPDATE reply_review_items SET draft_text='舊稿' || char(10) || '— there' WHERE id=?").run(item.id);
    expect((await listReplyReviewItems(db))[0].draft_text).toBe("舊稿");
    expect(storage.sql.prepare("SELECT draft_text FROM reply_review_items WHERE id=?").get(item.id)?.draft_text).toBe("舊稿\n— there");
    storage.sql.prepare("UPDATE reply_review_items SET status='sent',sent_at=?,final_text='舊稿' WHERE id=?").run(new Date().toISOString(),item.id);
    expect((await listReplyReviewItems(db,"sent"))[0].draft_text).toBe("舊稿\n— there");
  });

  it("strips legacy signatures before browser claiming and keeps the completion ledger identical", async () => {
    const queued = await queueDirectReplyForLineOaBrowserFallback(db,{conversationId:"Utest",sourceMessageId:"source",draftText:"代送內容",draftKind:"internal_direct_reply"});
    expect(queued.reviewItem?.draft_text).toBe("代送內容");
    // Simulate an already-approved signed row from before deployment.
    storage.sql.prepare("UPDATE reply_review_items SET draft_text='代送內容' || char(10) || '— there' WHERE id=?").run(queued.reviewItem!.id);
    const claimed = await claimLineOaBrowserFallbackReviewItem(db);
    expect(claimed?.draft_text).toBe("代送內容");
    expect(await claimLineOaBrowserFallbackReviewItem(db)).toBeNull();
    await completeLineOaBrowserFallbackReviewItem(db,claimed!.id,"echo-id");
    const completed = storage.sql.prepare("SELECT status,final_text FROM reply_review_items WHERE id=?").get(claimed!.id);
    expect(completed).toMatchObject({status:"sent",final_text:claimed!.draft_text});
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not mark imported owner or LINE replies, or notification messages, as our AI replies", async () => {
    for (const kind of ["line_oa_manual_reply","line_oa_auto_reply","owner_manual_reply","booking_notification"]) {
      const item = await insertReviewItem(db,{conversationId:"Utest",draftText:"外部內容",draftKind:kind,status:"pending"});
      expect(item.draft_text).toBe("外部內容");
    }
  });

  it("rejects signature-only drafts before queuing a browser send", async () => {
    await expect(queueDirectReplyForLineOaBrowserFallback(db,{conversationId:"Utest",sourceMessageId:"source",draftText:"— there",draftKind:"internal_direct_reply"})).rejects.toThrow("edited_text_required");
    expect(storage.sql.prepare("SELECT COUNT(*) AS n FROM reply_review_items").get()?.n).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects over-limit edits before approving or sending", async () => {
    const item = await insertReviewItem(db,{conversationId:"Utest",draftText:"原稿",draftKind:"there_bridge_reply",status:"pending"});
    await expect(approveReplyReviewItem(db,{id:item.id,actor:"owner",editedText:"字".repeat(5001)})).rejects.toThrow("reply_text_too_long");
    expect(storage.sql.prepare("SELECT status FROM reply_review_items WHERE id=?").get(item.id)?.status).toBe("pending");
    expect(fetch).not.toHaveBeenCalled();
  });
});
