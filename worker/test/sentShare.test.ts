import { describe, expect, it } from "vitest";
import type { Env } from "../src/config";
import { app } from "../src/index";
import { SENT_SHARE_LIFETIME_SECONDS, createSentShareToken } from "../src/sentShare";

const adminToken = "share-link-secret-value";

describe("passwordless sent-list share link", () => {
  it("requires the admin token and returns a seven-day link on the request origin", async () => {
    const unauthorized = await app.request("https://ops.example.com/admin/reply-review/share-link", {}, env());
    const before = Math.floor(Date.now() / 1000);
    const response = await app.request(
      "https://ops.example.com/admin/reply-review/share-link",
      { headers: { "x-admin-token": adminToken } },
      env()
    );
    const after = Math.floor(Date.now() / 1000);
    const payload = (await response.json()) as { ok: true; url: string; expires_at: string };
    const token = new URL(payload.url).pathname.split("/").at(-1)!;
    const expiresAtEpoch = Number(token.split(".")[0]);

    expect(unauthorized.status).toBe(401);
    expect(response.status).toBe(200);
    expect(payload.ok).toBe(true);
    expect(payload.url).toMatch(/^https:\/\/ops\.example\.com\/r\/sent\/\d+\.[A-Za-z0-9_-]+$/);
    expect(expiresAtEpoch).toBeGreaterThanOrEqual(before + SENT_SHARE_LIFETIME_SECONDS);
    expect(expiresAtEpoch).toBeLessThanOrEqual(after + SENT_SHARE_LIFETIME_SECONDS);
    expect(payload.expires_at).toBe(new Date(expiresAtEpoch * 1000).toISOString());
  });

  it("renders the sent list for a valid token as a read-only mobile HTML page", async () => {
    const db = new FakeD1([
      sentItem({
        display_name: "林小姐",
        final_text: "您好，已為您保留。\n<button>這只是客訊內容</button>"
      })
    ]);
    const expiresAtEpoch = Math.floor(Date.now() / 1000) + SENT_SHARE_LIFETIME_SECONDS;
    const token = await createSentShareToken(adminToken, expiresAtEpoch);
    const response = await app.request(`https://ops.example.com/r/sent/${token}`, {}, env(db));
    const html = await response.text();
    const lowerHtml = html.toLowerCase();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(html).toContain("已發送清冊");
    expect(html).toContain("林小姐");
    expect(html).toContain("2026-08-03T10:20:30.000Z");
    expect(html).toContain("您好，已為您保留。");
    expect(html).toContain("&lt;button&gt;這只是客訊內容&lt;/button&gt;");
    expect(html).toContain("已送達（狀態碼 200）");
    expect(html).toContain("若您先前已親自回覆過同一位客人，客人可能收到重複訊息，建議親自致意");
    expect(html).not.toContain(adminToken);
    expect(lowerHtml).not.toContain("admin token");
    expect(lowerHtml).not.toContain("<button");
    expect(lowerHtml).not.toContain("<input");
    expect(html).not.toContain("通行碼");
    expect(html).not.toContain("批核");
  });

  it("hides internal sent items while keeping guest items visible", async () => {
    const db = new FakeD1([
      sentItem({ id: "guest", final_text: "GUEST_VISIBLE_TEXT" }),
      sentItem({ id: "internal-kind", draft_kind: "internal_notice", final_text: "INTERNAL_KIND_HIDDEN" }),
      sentItem({
        id: "internal-test",
        conversation_id: "U00000000000000000000000000000001",
        final_text: "INTERNAL_TEST_HIDDEN"
      }),
      sentItem({
        id: "internal-owner",
        conversation_id: "U00000000000000000000000000000002",
        final_text: "INTERNAL_OWNER_HIDDEN"
      }),
      sentItem({
        id: "internal-manager",
        conversation_id: "U00000000000000000000000000000003",
        final_text: "INTERNAL_MANAGER_HIDDEN"
      })
    ]);
    const token = await createSentShareToken(
      adminToken,
      Math.floor(Date.now() / 1000) + SENT_SHARE_LIFETIME_SECONDS
    );
    const response = await app.request(`https://ops.example.com/r/sent/${token}`, {}, env(db));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("GUEST_VISIBLE_TEXT");
    expect(html).not.toContain("INTERNAL_KIND_HIDDEN");
    expect(html).not.toContain("INTERNAL_TEST_HIDDEN");
    expect(html).not.toContain("INTERNAL_OWNER_HIDDEN");
    expect(html).not.toContain("INTERNAL_MANAGER_HIDDEN");
  });

  it("returns a visible 410 page for a tampered token", async () => {
    const token = await createSentShareToken(
      adminToken,
      Math.floor(Date.now() / 1000) + SENT_SHARE_LIFETIME_SECONDS
    );
    const [expiresAt, signature] = token.split(".");
    const replacement = signature[0] === "A" ? "B" : "A";
    const response = await app.request(
      `https://ops.example.com/r/sent/${expiresAt}.${replacement}${signature.slice(1)}`,
      {},
      env(new FakeD1())
    );
    const html = await response.text();

    expect(response.status).toBe(410);
    expect(html).toContain("連結已失效");
    expect(html).toContain("已過期或無效");
  });

  it("returns a visible 410 page for an expired token", async () => {
    const token = await createSentShareToken(adminToken, Math.floor(Date.now() / 1000) - 1);
    const response = await app.request(
      `https://ops.example.com/r/sent/${token}`,
      {},
      env(new FakeD1())
    );
    const html = await response.text();

    expect(response.status).toBe(410);
    expect(html).toContain("連結已失效");
    expect(html).toContain("索取新的連結");
  });
});

function env(db?: FakeD1): Env {
  return {
    ADMIN_API_TOKEN: adminToken,
    DB: db as unknown as D1Database | undefined
  };
}

function sentItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "review-sent",
    conversation_id: "Uguest",
    source_message_id: "msg-guest",
    source_text: "客人問題",
    draft_text: "您好，已為您保留。",
    draft_kind: "there_bridge_reply",
    status: "sent",
    decision: "send_as_is",
    decided_by: "管家",
    decided_at: "2026-08-03T10:19:00.000Z",
    sent_at: "2026-08-03T10:20:30.000Z",
    line_status: 200,
    blocked_reason: null,
    final_text: "您好，已為您保留。",
    annotation: null,
    created_at: "2026-08-03T10:18:00.000Z",
    updated_at: "2026-08-03T10:20:30.000Z",
    ...overrides
  };
}

class FakeD1 {
  constructor(private readonly rows: Array<Record<string, unknown>> = []) {}

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.rows, sql);
  }
}

class FakeStatement {
  private values: unknown[] = [];

  constructor(
    private readonly rows: Array<Record<string, unknown>>,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): FakeStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    if (normalize(this.sql).startsWith("select display_name from line_display_names")) {
      const conversationId = String(this.values[0]);
      const row = this.rows.find((item) => item.conversation_id === conversationId);
      return (row?.display_name ? { display_name: row.display_name } : null) as T | null;
    }
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    if (normalize(this.sql).includes("from reply_review_items r")) {
      const status = String(this.values[0]);
      const excludesInternal = normalize(this.sql).includes("r.draft_kind not like 'internal%'");
      const internalConversationIds = new Set(this.values.slice(1).map(String));
      const results = this.rows
        .filter((item) => item.status === status)
        .filter(
          (item) =>
            !excludesInternal ||
            (!String(item.draft_kind ?? "").toLowerCase().startsWith("internal") &&
              !internalConversationIds.has(String(item.conversation_id ?? "")))
        )
        .map((item) => ({ ...item })) as T[];
      return d1Result(results);
    }
    throw new Error(`Unsupported SQL all: ${this.sql}`);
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
