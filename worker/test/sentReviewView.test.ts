import { describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import type { ReplyReviewItem } from "../src/replyAuthority";

describe("sent reply-review list", () => {
  it("returns the required sent fields with display names in newest-first order", async () => {
    const db = new SentReviewD1([
      sentItem({
        id: "sent-older",
        conversation_id: "Uolder",
        draft_text: "較早發出的完整訊息",
        sent_at: "2026-08-03T08:00:00.000Z",
        line_status: 200
      }),
      sentItem({
        id: "sent-newer",
        conversation_id: "Unewer",
        draft_text: "較晚發出的完整訊息",
        sent_at: "2026-08-03T09:00:00.000Z",
        line_status: 202
      }),
      sentItem({ id: "pending-row", conversation_id: "Upending", status: "pending", sent_at: null }),
      sentItem({ id: "internal-kind", conversation_id: "Uinternal-kind", draft_kind: "internal_notice" }),
      sentItem({ id: "internal-test", conversation_id: "U00000000000000000000000000000001" }),
      sentItem({ id: "internal-owner", conversation_id: "U00000000000000000000000000000002" }),
      sentItem({ id: "internal-manager", conversation_id: "U00000000000000000000000000000003" })
    ]);
    db.displayNames.set("Uolder", "陳小姐");
    db.displayNames.set("Unewer", "林小姐");
    vi.stubGlobal("fetch", vi.fn());

    const response = await app.request(
      "/admin/reply-review?status=sent",
      { headers: { "x-admin-token": "admin-token" } },
      {
        ADMIN_API_TOKEN: "admin-token",
        DB: db as unknown as D1Database
      }
    );
    const payload = (await response.json()) as { ok: boolean; items: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    expect(payload.items.map((item) => item.id)).toEqual(["sent-newer", "sent-older"]);
    expect(payload.items[0]).toMatchObject({
      display_name: "林小姐",
      draft_text: "較晚發出的完整訊息",
      sent_at: "2026-08-03T09:00:00.000Z",
      line_status: 202
    });
    expect(db.reviewListSql).toMatch(/r\.draft_kind NOT LIKE 'internal%'/i);
    expect(db.reviewListSql).toMatch(/r\.conversation_id NOT IN/i);
    expect(db.reviewListSql).toMatch(/ORDER BY r\.sent_at DESC/i);
    expect(fetch).not.toHaveBeenCalled();
  });
});

function sentItem(overrides: Partial<ReplyReviewItem> = {}): ReplyReviewItem {
  return {
    id: "sent-row",
    conversation_id: "Uguest",
    source_message_id: null,
    source_text: "客人原訊息",
    draft_text: "已發出的完整訊息",
    draft_kind: "there_bridge_reply",
    status: "sent",
    decision: "send_as_is",
    decided_by: "console",
    decided_at: "2026-08-03T07:59:00.000Z",
    sent_at: "2026-08-03T08:00:00.000Z",
    line_status: 200,
    blocked_reason: null,
    final_text: "已發出的完整訊息",
    annotation: null,
    created_at: "2026-08-03T07:58:00.000Z",
    updated_at: "2026-08-03T08:00:00.000Z",
    ...overrides
  };
}

class SentReviewD1 {
  readonly displayNames = new Map<string, string>();
  reviewListSql = "";

  constructor(readonly reviews: ReplyReviewItem[]) {}

  prepare(sql: string): SentReviewStatement {
    return new SentReviewStatement(this, sql);
  }
}

class SentReviewStatement {
  private values: unknown[] = [];

  constructor(private readonly db: SentReviewD1, private readonly sql: string) {}

  bind(...values: unknown[]): SentReviewStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    if (normalize(this.sql).startsWith("select display_name from line_display_names")) {
      const displayName = this.db.displayNames.get(String(this.values[0]));
      return (displayName === undefined ? null : { display_name: displayName }) as T | null;
    }
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    if (!normalize(this.sql).includes("from reply_review_items r")) {
      throw new Error(`Unsupported SQL all: ${this.sql}`);
    }
    this.db.reviewListSql = this.sql;
    const status = String(this.values[0]);
    const excludesInternal = normalize(this.sql).includes("r.draft_kind not like 'internal%'");
    const internalConversationIds = new Set(this.values.slice(1).map(String));
    const rows = this.db.reviews
      .filter((item) => item.status === status)
      .filter(
        (item) =>
          !excludesInternal ||
          (!item.draft_kind.toLowerCase().startsWith("internal") &&
            !internalConversationIds.has(item.conversation_id))
      )
      .sort((a, b) => {
        if (status === "sent") {
          return (b.sent_at ?? "").localeCompare(a.sent_at ?? "") || b.id.localeCompare(a.id);
        }
        return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
      });
    return d1Result(rows as T[]);
  }

  async run(): Promise<D1Result> {
    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T>(results: T[]): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      served_by: "fake",
      duration: 0,
      changes: 0,
      last_row_id: 0,
      changed_db: false,
      size_after: 0,
      rows_read: results.length,
      rows_written: 0
    }
  };
}
