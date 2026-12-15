import { describe, expect, it } from "vitest";
import { replyReviewStatuses } from "../src/console";
import { app } from "../src/index";

describe("owner-replied LINE OA review bucket", () => {
  it("exposes an owner-replied page/status beside the normal pending review queue", () => {
    expect(replyReviewStatuses).toContainEqual({ value: "owner_replied", label: "業主有回" });
    expect(replyReviewStatuses).toContainEqual({ value: "line_replied", label: "LINE 已回覆" });
  });

  it("lists only pending LINE OA owner/manual replies in the owner-replied bucket", async () => {
    const db = new OwnerRepliedD1();
    const response = await app.request(
      "/admin/reply-review?status=owner_replied",
      { headers: { "x-admin-token": "admin-token" } },
      { ADMIN_API_TOKEN: "admin-token", DB: db as unknown as D1Database }
    );
    const payload = (await response.json()) as { ok: boolean; items: Array<{ id: string; draft_kind: string; draft_text: string }> };

    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    expect(payload.items.map((item) => item.id)).toEqual(["owner-1", "line-1"]);
    expect(payload.items[0]).toMatchObject({
      status: "owner_replied",
      draft_kind: "owner_manual_reply",
      draft_text: "業主已回覆：目前還有房，請提供人數。"
    });
    expect(db.lastAllBindValues).toEqual(["pending", "owner_manual_reply", "line_oa_manual_reply"]);
  });

  it("keeps owner-replied items out of the sendable pending queue to prevent duplicate LINE sends", async () => {
    const db = new OwnerRepliedD1();
    const response = await app.request(
      "/admin/reply-review?status=pending",
      { headers: { "x-admin-token": "admin-token" } },
      { ADMIN_API_TOKEN: "admin-token", DB: db as unknown as D1Database }
    );
    const payload = (await response.json()) as { items: Array<{ id: string }> };

    expect(response.status).toBe(200);
    expect(payload.items.map((item) => item.id)).toEqual(["guest-1"]);
    expect(db.lastAllBindValues).toEqual(["pending", "owner_manual_reply", "line_oa_manual_reply", "line_oa_auto_reply", "line_oa_unclassified_reply", "line_oa_replied"]);
    expect(normalize(db.lastAllSql)).toContain("key = 'reply_review_live_after'");
    expect(normalize(db.lastAllSql)).toContain("r.created_at >= coalesce");
    expect(normalize(db.lastAllSql)).toContain("latest.chat_id = source_shadow.chat_id");
    expect(normalize(db.lastAllSql)).toContain("order by latest.msg_time desc, latest.id desc");
    expect(normalize(db.lastAllSql)).not.toContain("newer.msg_time > original.msg_time");
    expect(normalize(db.lastAllSql)).toContain("r.draft_kind <> 'line_oa_shadow_monitor'");
    expect(normalize(db.lastAllSql)).toContain("r.draft_kind not like 'internal%'");
  });

  it("lists LINE automatic and unclassified replies separately from owner manual replies", async () => {
    const db = new OwnerRepliedD1();
    const response = await app.request(
      "/admin/reply-review?status=line_replied",
      { headers: { "x-admin-token": "admin-token" } },
      { ADMIN_API_TOKEN: "admin-token", DB: db as unknown as D1Database }
    );
    const payload = (await response.json()) as { items: Array<{ id: string; status: string; draft_kind: string }> };

    expect(response.status).toBe(200);
    expect(payload.items.map((item) => item.id)).toEqual(["line-auto-1", "line-unknown-1", "line-legacy-1"]);
    expect(payload.items.every((item) => item.status === "line_replied")).toBe(true);
    expect(db.lastAllBindValues).toEqual(["pending", "line_oa_auto_reply", "line_oa_unclassified_reply", "line_oa_replied"]);
    expect(normalize(db.lastAllSql)).toContain("partition by earliest.source_message_id");
    expect(normalize(db.lastAllSql)).toContain("order by earliest.created_at, earliest.id");
    expect(normalize(db.lastAllSql)).toContain("first_seen.seen_rank = 1");
    expect(normalize(db.lastAllSql)).toContain("order by r.created_at desc, r.id desc");
    expect(normalize(db.lastAllSql)).toContain("limit 201");
  });
});

class OwnerRepliedD1 {
  lastAllBindValues: unknown[] = [];
  lastAllSql = "";
  rows = [
    review({ id: "guest-1", draft_kind: "there_bridge_reply", draft_text: "AI小幫手草稿" }),
    review({ id: "owner-1", draft_kind: "owner_manual_reply", draft_text: "業主已回覆：目前還有房，請提供人數。" }),
    review({ id: "line-1", draft_kind: "line_oa_manual_reply", draft_text: "業主人工回覆：這天目前還可以安排。" }),
    review({ id: "line-auto-1", draft_kind: "line_oa_auto_reply", draft_text: "LINE 自動回覆：HI! 我們是範例民宿" }),
    review({ id: "line-unknown-1", draft_kind: "line_oa_unclassified_reply", draft_text: "LINE 回覆（來源待辨識）：舊資料" }),
    review({ id: "line-legacy-1", draft_kind: "line_oa_replied", draft_text: "LINE 已回覆：舊資料" }),
    review({ id: "sent-owner", status: "sent", draft_kind: "owner_manual_reply", draft_text: "已送出" })
  ];

  prepare(sql: string): OwnerRepliedStatement {
    return new OwnerRepliedStatement(this, sql);
  }
}

class OwnerRepliedStatement {
  private values: unknown[] = [];
  constructor(private readonly db: OwnerRepliedD1, private readonly sql: string) {}
  bind(...values: unknown[]): OwnerRepliedStatement {
    this.values = values;
    return this;
  }
  async first<T>(): Promise<T | null> {
    return null;
  }
  async all<T>(): Promise<D1Result<T>> {
    if (!normalize(this.sql).includes("from reply_review_items r")) {
      throw new Error(`Unsupported SQL all: ${this.sql}`);
    }
    this.db.lastAllBindValues = this.values;
    this.db.lastAllSql = this.sql;
    const [status, ...draftKinds] = this.values.map(String);
    const excludesDraftKind = normalize(this.sql).includes("r.draft_kind <> ?") || normalize(this.sql).includes("r.draft_kind not in");
    const rows = this.db.rows.filter((row) => row.status === status && (draftKinds.length ? (excludesDraftKind ? !draftKinds.includes(String(row.draft_kind)) : draftKinds.includes(String(row.draft_kind))) : true));
    return d1Result(rows as T[]);
  }
  async run(): Promise<D1Result> {
    return d1Result();
  }
}

function review(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "review",
    conversation_id: "Ucustomer",
    source_message_id: "msg-1",
    source_text: "客人問：還有房嗎？",
    draft_text: "草稿",
    draft_kind: "there_bridge_reply",
    status: "pending",
    decision: null,
    decided_by: null,
    decided_at: null,
    sent_at: null,
    line_status: null,
    blocked_reason: null,
    final_text: null,
    annotation: null,
    created_at: "2026-08-06T00:00:00.000Z",
    updated_at: "2026-08-06T00:00:00.000Z",
    ...overrides
  };
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T = unknown>(results: T[] = []): D1Result<T> {
  return { success: true, results, meta: {} as D1Meta & Record<string, unknown> };
}
