import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { buildConsoleSummary } from "../src/consoleSummary";
import type { DraftInquiryRow } from "../src/draftInquiries";
import type { LineWebhookBody } from "../src/line/router";
import { createLineSignature } from "../src/line/verify";
import { runWatchdogScan } from "../src/watchdog";

const adminToken = "unit-test-token";
const lineSecret = "unit-test-channel-secret";
const lineToken = "line-token";
const managerId = "U00000000000000000000000000000002";
const now = new Date("2026-07-07T02:00:00.000Z");

describe("draft inquiry watchdog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("pushes one overdue digest, logs per draft, and stays idempotent", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "aaaa1111-0000-4000-8000-000000000001", text: "想訂房 7/12 還有房嗎？" }));
    db.seedDraftInquiry(
      draft({
        id: "bbbb2222-0000-4000-8000-000000000002",
        text: "剛剛才問",
        created_at: "2026-07-07T01:58:30.000Z"
      })
    );
    db.seedDraftInquiry(
      draft({
        id: "cccc3333-0000-4000-8000-000000000003",
        text: "已處理",
        status: "handled"
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const first = await runWatchdogScan(env(db, { MANAGER_NOTIFY_TARGET: managerId }) as never, now);
    const second = await runWatchdogScan(env(db, { MANAGER_NOTIFY_TARGET: managerId }) as never, now);

    expect(first).toMatchObject({ overdue: 1, notified: 1, status: "sent" });
    expect(second).toMatchObject({ overdue: 0, notified: 0, status: "not_needed" });
    expect(pushTexts(fetchMock)).toHaveLength(1);
    expect(pushTexts(fetchMock)[0]).toContain("逾時未回：1 筆");
    expect(pushTexts(fetchMock)[0]).toContain("aaaa1111");
    expect(pushTexts(fetchMock)[0]).toContain("想訂房 7/12 還有房嗎？");
    expect(pushTexts(fetchMock)[0]).toContain("銷單指令：銷單 aaaa1111");
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({
        order_no: "draft_inquiry_overdue:aaaa1111-0000-4000-8000-000000000001",
        kind: "draft_inquiry_overdue",
        target: managerId
      })
    ]);
  });

  it("handles cancel commands from an internal manager identity without entering There inbox", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "dddd1111-0000-4000-8000-000000000001" }));
    db.seedDraftInquiry(draft({ id: "eeee2222-0000-4000-8000-000000000002" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("銷單 dddd1111 eeee2222", managerId), {
      MANAGER_NOTIFY_TARGET: managerId
    });
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["watchdog_command"]);
    expect(db.draftInquiries.every((row) => row.status === "handled")).toBe(true);
    expect(replyTexts(fetchMock)).toEqual(["已銷單 2 筆"]);
    expect(db.inboxRows).toHaveLength(0);
  });

  it("ignores normal text from an internal manager identity without creating a guest inquiry", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("想訂房 7/12 還有房嗎？", managerId), {
      MANAGER_NOTIFY_TARGET: managerId
    });
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["internal_identity_ignored"]);
    expect(db.draftInquiries).toHaveLength(0);
    expect(db.inboxRows).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("excludes internal identities from overdue watchdog scans", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "owner1111-0000-4000-8000-000000000001", line_user_id: managerId }));
    db.seedDraftInquiry(draft({ id: "guest1111-0000-4000-8000-000000000002", line_user_id: "Ucustomer" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await runWatchdogScan(env(db, { MANAGER_NOTIFY_TARGET: managerId }) as never, now);

    expect(result).toMatchObject({ scanned: 1, overdue: 1, notified: 1, status: "sent" });
    expect(pushTexts(fetchMock)[0]).toContain("guest111");
    expect(pushTexts(fetchMock)[0]).not.toContain("owner1111");
  });

  it("includes an allowlisted internal identity in the overdue reminder", async () => {
    const db = new FakeD1Database();
    db.settings.set("there_reply_allowlist", managerId);
    db.seedDraftInquiry(draft({ id: "allow1111-0000-4000-8000-000000000001", line_user_id: managerId }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await runWatchdogScan(env(db, { MANAGER_NOTIFY_TARGET: managerId }) as never, now);

    expect(result).toMatchObject({ scanned: 1, overdue: 1, notified: 1, status: "sent" });
    expect(pushTexts(fetchMock)[0]).toContain("allow111");
  });

  it("keeps an internal identity out of the overdue reminder when the allowlist is empty", async () => {
    const db = new FakeD1Database();
    db.settings.set("there_reply_allowlist", "");
    db.seedDraftInquiry(draft({ id: "owner3333-0000-4000-8000-000000000001", line_user_id: managerId }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await runWatchdogScan(env(db, { MANAGER_NOTIFY_TARGET: managerId }) as never, now);

    expect(result).toMatchObject({ scanned: 0, overdue: 0, notified: 0, status: "not_needed" });
    expect(pushTexts(fetchMock)).toEqual([]);
  });

  it("uses the same real draft fixture count as the console summary after internal identity exclusion", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "owner2222-0000-4000-8000-000000000001", line_user_id: managerId }));
    db.seedDraftInquiry(draft({ id: "guest2222-0000-4000-8000-000000000002", line_user_id: "Ucustomer" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const summary = await buildConsoleSummary(db as unknown as D1Database, now);
    const watchdog = await runWatchdogScan(env(db, { MANAGER_NOTIFY_TARGET: managerId }) as never, now);

    expect(summary.pending_inquiries.map((row) => row.id)).toEqual(["guest2222-0000-4000-8000-000000000002"]);
    expect(watchdog.scanned).toBe(summary.pending_inquiries.length);
    expect(watchdog).toMatchObject({ scanned: 1, overdue: 1, notified: 1, status: "sent" });
    expect(pushTexts(fetchMock)[0]).toContain("guest222");
    expect(pushTexts(fetchMock)[0]).not.toContain("owner2222");
  });

  it("supports clearing all pending drafts", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "ffff1111-0000-4000-8000-000000000001" }));
    db.seedDraftInquiry(draft({ id: "ffff2222-0000-4000-8000-000000000002" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("銷單全部", managerId), {
      MANAGER_NOTIFY_TARGET: managerId
    });

    expect(response.status).toBe(200);
    expect(db.draftInquiries.every((row) => row.status === "handled")).toBe(true);
    expect(replyTexts(fetchMock)).toEqual(["已銷單 2 筆"]);
  });

  it("reports unknown and ambiguous short codes without clearing the wrong draft", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "abcd1111-0000-4000-8000-000000000001" }));
    db.seedDraftInquiry(draft({ id: "abcd2222-0000-4000-8000-000000000002" }));
    db.seedDraftInquiry(draft({ id: "zzzz3333-0000-4000-8000-000000000003" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("銷單 abcd missing zzzz3333", managerId), {
      MANAGER_NOTIFY_TARGET: managerId
    });

    expect(response.status).toBe(200);
    expect(db.draftInquiries.find((row) => row.id.startsWith("zzzz"))?.status).toBe("handled");
    expect(db.draftInquiries.filter((row) => row.id.startsWith("abcd")).map((row) => row.status)).toEqual([
      "pending",
      "pending"
    ]);
    expect(replyTexts(fetchMock)).toEqual([
      ["已銷單 1 筆", "代碼 abcd 對到多筆，請用更長碼。", "查無代碼 missing"].join("\n")
    ]);
  });

  it("lets non-manager cancel-looking text pass through the normal text path", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft({ id: "gggg1111-0000-4000-8000-000000000001" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("銷單 gggg1111", "Ucustomer"), {
      MANAGER_NOTIFY_TARGET: managerId
    });
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["text"]);
    expect(db.draftInquiries[0].status).toBe("pending");
    expect(db.inboxRows).toHaveLength(1);
  });
});

async function signedWebhook(
  db: FakeD1Database,
  body: LineWebhookBody,
  overrides: Record<string, unknown> = {}
): Promise<Response> {
  const rawBody = JSON.stringify(body);
  const signature = await createLineSignature(rawBody, lineSecret);
  return app.request(
    "/line/webhook",
    {
      method: "POST",
      headers: {
        "x-line-signature": signature,
        "content-type": "application/json"
      },
      body: rawBody
    },
    env(db, overrides)
  );
}

function textWebhook(text: string, userId: string): LineWebhookBody {
  return {
    events: [
      {
        type: "message",
        replyToken: "reply-token",
        source: {
          type: "user",
          userId
        },
        timestamp: Date.parse("2026-07-07T02:00:00.000Z"),
        message: {
          id: `message-${text.length}-${userId}`,
          type: "text",
          text
        }
      }
    ]
  };
}

function env(db: FakeD1Database, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ADMIN_API_TOKEN: adminToken,
    LINE_CHANNEL_SECRET: lineSecret,
    LINE_CHANNEL_ACCESS_TOKEN: lineToken,
    DB: db as unknown as D1Database,
    ...overrides
  };
}

function draft(overrides: Partial<DraftInquiryRow> = {}): DraftInquiryRow {
  return {
    id: "aaaa1111-0000-4000-8000-000000000001",
    line_user_id: "Ucustomer",
    text: "想訂房",
    matched_keyword: "訂房",
    created_at: "2026-07-07T01:55:00.000Z",
    status: "pending",
    ...overrides
  };
}

interface NotificationLogRow {
  id: string;
  order_no: string;
  kind: string;
  target: string;
  sent_at: string;
  updated_at: string;
  payload_preview: string | null;
  status: "sent" | "failed" | "retrying" | "skipped";
  error: string | null;
}

interface InboxRow {
  id: string;
  status: string;
}

class FakeD1Database {
  readonly settings = new Map<string, string>();
  readonly draftInquiries: DraftInquiryRow[] = [];
  readonly notificationLogs: NotificationLogRow[] = [];
  readonly inboxRows: InboxRow[] = [];

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedDraftInquiry(row: DraftInquiryRow): void {
    this.draftInquiries.push(clone(row));
  }

  seedNotificationLog(row: NotificationLogRow): void {
    this.notificationLogs.push(clone(row));
  }
}

class FakeD1PreparedStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: FakeD1Database,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): FakeD1PreparedStatement {
    this.values = values;
    return this;
  }

  async run(): Promise<D1Result> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("insert into notification_log") || normalized.startsWith("insert or ignore into notification_log")) {
      const [id, orderNo, kind, target, sentAt, updatedAt, payloadPreview, status, error] = this.values as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        NotificationLogRow["status"],
        string | null
      ];
      if (
        normalized.startsWith("insert or ignore into notification_log") &&
        this.db.notificationLogs.some((log) => log.order_no === orderNo && log.kind === kind && log.target === target)
      ) {
        return d1Result([], 0);
      }
      this.db.seedNotificationLog({
        id,
        order_no: orderNo,
        kind,
        target,
        sent_at: sentAt,
        updated_at: updatedAt,
        payload_preview: payloadPreview,
        status,
        error
      });
      return d1Result([], 1);
    }

    if (normalized.startsWith("update notification_log")) {
      const [sentAt, updatedAt, payloadPreview, status, error, id] = this.values as [
        string,
        string,
        string,
        NotificationLogRow["status"],
        string | null,
        string
      ];
      const row = this.db.notificationLogs.find((item) => item.id === id);
      if (row) {
        row.sent_at = sentAt;
        row.updated_at = updatedAt;
        row.payload_preview = payloadPreview;
        row.status = status;
        row.error = error;
      }
      return d1Result([], row ? 1 : 0);
    }

    if (normalized.startsWith("update draft_inquiries set status")) {
      const [id] = this.values as [string];
      const row = this.db.draftInquiries.find((item) => item.id === id && item.status === "pending");
      if (row) {
        row.status = "handled";
      }
      return d1Result();
    }

    if (normalized.startsWith("insert or ignore into there_inbox")) {
      const [id] = this.values as [string];
      if (!this.db.inboxRows.some((row) => row.id === id)) {
        this.db.inboxRows.push({ id, status: "pending" });
        return d1Result([], 1);
      }
      return d1Result([], 0);
    }

    if (normalized.startsWith("update there_inbox set status=?")) {
      const [status, , , , id] = this.values as [string, number, string, string, string];
      const row = this.db.inboxRows.find((item) => item.id === id);
      if (row) {
        row.status = status;
      }
      return d1Result();
    }

    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select value from app_settings where key")) {
      const key = String(this.values[0]);
      if (key === "there_auto_reply_paused") {
        return { value: "0" } as T;
      }
      return (this.db.settings.has(key) ? { value: this.db.settings.get(key) } : null) as T | null;
    }

    if (normalized.startsWith("select max(imported_at)")) {
      return { last_imported_at: null } as T;
    }

    if (normalized.startsWith("select count(*) as today_imported_count")) {
      return { today_imported_count: 0 } as T;
    }

    if (normalized.startsWith("select count(*) as total") && normalized.includes("from there_inbox")) {
      return { total: 0, distinct_senders: 0, last_24h: 0, latest_at: null } as T;
    }

    if (normalized.startsWith("select id from notification_log where order_no")) {
      const [orderNo, kind] = this.values as [string, string];
      const row = this.db.notificationLogs.find((log) => log.order_no === orderNo && log.kind === kind) ?? null;
      return (row ? { id: row.id } : null) as T | null;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from draft_inquiries where status = 'pending' and created_at")) {
      const [cutoffIso, minIso] = this.values as [string, string];
      const excluded = new Set(this.values.slice(2).map(String));
      return d1Result(
        this.db.draftInquiries
          .filter((row) => row.status === "pending" && row.created_at <= cutoffIso && row.created_at >= minIso && !excluded.has(row.line_user_id))
          .sort((a, b) => a.created_at.localeCompare(b.created_at)) as T[]
      );
    }

    if (normalized.startsWith("select * from draft_inquiries where status = 'pending'")) {
      const excluded = new Set(this.values.map(String));
      return d1Result(
        this.db.draftInquiries
          .filter((row) => row.status === "pending" && !excluded.has(row.line_user_id))
          .sort((a, b) =>
            normalized.includes("desc") ? b.created_at.localeCompare(a.created_at) : a.created_at.localeCompare(b.created_at)
          ) as T[]
      );
    }

    if (
      normalized.startsWith("select * from bookings") ||
      normalized.startsWith("select * from payment_events") ||
      normalized.startsWith("select * from cleaning_dispatches") ||
      normalized.includes("from checkin_requests")
    ) {
      return d1Result([]);
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function pushTexts(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter((call) => String(call[0]).endsWith("/push"))
    .map((call) => {
      const payload = JSON.parse(String((call[1] as RequestInit).body)) as { messages: Array<{ text: string }> };
      return payload.messages[0].text;
    });
}

function replyTexts(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter((call) => String(call[0]).endsWith("/reply"))
    .map((call) => {
      const payload = JSON.parse(String((call[1] as RequestInit).body)) as { messages: Array<{ text: string }> };
      return payload.messages[0].text;
    });
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T = unknown>(results: T[] = [], changes = 1): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      served_by: "fake",
      duration: 0,
      changes,
      last_row_id: 0,
      changed_db: true,
      size_after: 0,
      rows_read: 0,
      rows_written: changes
    }
  };
}

function clone<T>(value: T): T {
  return value === null ? value : JSON.parse(JSON.stringify(value));
}

