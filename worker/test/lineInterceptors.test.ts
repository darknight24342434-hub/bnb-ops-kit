import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import type { StoredBooking } from "../src/bookings";
import type { CleaningDispatchRow } from "../src/cleaningDispatches";
import { CLEANING_TEMPLATES } from "../src/cleaningTemplates";
import type { DraftInquiryRow } from "../src/draftInquiries";
import { routeLineWebhook, type LineHandlerSet, type LineWebhookBody } from "../src/line/router";
import { createLineSignature } from "../src/line/verify";

const adminToken = "unit-test-token";
const lineSecret = "unit-test-channel-secret";
const lineToken = "line-token";
const now = new Date("2026-07-07T02:00:00.000Z");
const today = "2026-07-07";
const knownBuilding = Object.keys(CLEANING_TEMPLATES)[0];

describe("LINE 1:1 text interceptors", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps OBE binding ahead of checkout dispatch and draft inquiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkout_date: today,
        has_bbq: 1,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(
      db,
      textWebhook("我的訂房 OBE53650100026061602，想確認 checkout 退房")
    );
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["booking_line_bound"]);
    expect(db.bookings.get("OBE53650100026061602")?.line_user_id).toBe("Ucustomer");
    expect(db.cleaningDispatches).toHaveLength(0);
    expect(db.draftInquiries).toHaveLength(0);
    expect(replyTexts(fetchMock)).toEqual(["已為您綁定訂單 OBE53650100026061602"]);
    expect(pushTexts(fetchMock)).toHaveLength(0);
  });

  it("dispatches today's bound checkout keyword internally without replying to the guest", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const db = new FakeD1Database();
    db.seedLineGroup({
      group_id: "Ccleaning",
      joined_at: "2026-07-06T00:00:00.000Z",
      left_at: null,
      last_event_at: null
    });
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061603",
        checkout_date: today,
        line_user_id: "Ucustomer",
        has_bbq: 1,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("我們要 checkout 了"), {
      CLEANING_GROUP_TARGET: "Ccleaning"
    });
    const json = (await response.json()) as { result: { handled: string[] } };
    const dispatches = [...db.cleaningDispatches.values()];

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["checkout_auto_dispatch"]);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      order_no: "OBE53650100026061603",
      status: "sent",
      sent_at: "2026-07-07T02:00:00.000Z"
    });
    expect(pushTargets(fetchMock)).toEqual(["Ccleaning"]);
    expect(replyTexts(fetchMock)).toHaveLength(0);
  });

  it("does not trigger checkout dispatch for non-today checkout and falls through", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061604",
        checkout_date: "2026-07-10",
        line_user_id: "Ucustomer",
        has_bbq: 0,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("請問退房幾點？"));
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["text"]);
    expect(db.cleaningDispatches).toHaveLength(0);
    expect(replyTexts(fetchMock)).toEqual([]);
  });

  it("does not trigger checkout dispatch for an unbound guest and falls through", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061605",
        checkout_date: today,
        line_user_id: null,
        has_bbq: 0,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("退房需要注意什麼？"));
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["text"]);
    expect(db.cleaningDispatches).toHaveLength(0);
    expect(replyTexts(fetchMock)).toEqual([]);
  });

  it("creates one draft inquiry, pushes one manager reminder, and suppresses duplicates for 10 minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = textWebhook("想訂房 7/12 包棟還有房嗎？");

    const firstResponse = await signedWebhook(db, body, { MANAGER_NOTIFY_TARGET: "Umanager" });
    const firstJson = (await firstResponse.json()) as { result: { handled: string[] } };
    const secondResponse = await signedWebhook(db, body, { MANAGER_NOTIFY_TARGET: "Umanager" });
    const secondJson = (await secondResponse.json()) as { result: { handled: string[] } };
    const listResponse = await app.request(
      "/admin/draft-inquiries?status=pending",
      {
        method: "GET",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db)
    );
    const unauthorized = await app.request("/admin/draft-inquiries?status=pending", { method: "GET" }, env(db));
    const rows = (await listResponse.json()) as DraftInquiryRow[];

    expect(firstJson.result.handled).toEqual(["draft_inquiry_created", "text"]);
    expect(secondJson.result.handled).toEqual(["draft_inquiry_duplicate", "text"]);
    expect(db.draftInquiries).toHaveLength(1);
    expect(db.notificationLogs).toHaveLength(1);
    expect(db.notificationLogs[0]).toMatchObject({
      kind: "draft_inquiry",
      target: "Umanager"
    });
    expect(pushTargets(fetchMock)).toEqual(["Umanager"]);
    expect(pushTexts(fetchMock)[0]).toContain("想訂房 7/12 包棟還有房嗎？");
    expect(replyTexts(fetchMock)).toHaveLength(0);
    expect(listResponse.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      line_user_id: "Ucustomer",
      text: "想訂房 7/12 包棟還有房嗎？",
      status: "pending"
    });
    expect(unauthorized.status).toBe(401);
  });

  it("passes unmatched 1:1 text through the existing route", async () => {
    const handlers: LineHandlerSet = {
      onText: vi.fn(async () => ({ handled: true as const, kind: "text" })),
      onImage: vi.fn(async () => ({ handled: true as const, kind: "image" })),
      onPostback: vi.fn(async () => ({ handled: true as const, kind: "postback" }))
    };
    const result = await routeLineWebhook(textWebhook("今天附近有停車位嗎？"), env(new FakeD1Database()), handlers);

    expect(result.handled).toEqual(["text"]);
    expect(handlers.onText).toHaveBeenCalledTimes(1);
  });

  it("creates a booking draft and still continues the same message to the customer reply handler", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const handlers: LineHandlerSet = {
      onText: vi.fn(async () => ({ handled: true as const, kind: "text" })),
      onImage: vi.fn(async () => ({ handled: true as const, kind: "image" })),
      onPostback: vi.fn(async () => ({ handled: true as const, kind: "postback" }))
    };

    const result = await routeLineWebhook(
      textWebhook("12/1有房嗎"),
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }) as never,
      handlers
    );

    expect(result.handled).toEqual(["draft_inquiry_created", "text"]);
    expect(handlers.onText).toHaveBeenCalledTimes(1);
    expect(db.draftInquiries).toHaveLength(1);
    expect(pushTargets(fetchMock)).toEqual(["Umanager"]);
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

function textWebhook(text: string): LineWebhookBody {
  return {
    events: [
      {
        type: "message",
        replyToken: "reply-token",
        source: {
          type: "user",
          userId: "Ucustomer"
        },
        timestamp: Date.parse("2026-07-07T01:00:00.000Z"),
        message: {
          id: "text-message-1",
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

function booking(overrides: Partial<StoredBooking> = {}): StoredBooking {
  return {
    order_no: "OBE53650100026061602",
    ordered_at: null,
    checkin_date: "2026-07-06",
    checkout_date: today,
    customer_last_name: null,
    customer_first_name: null,
    room_type_raw: knownBuilding,
    building: knownBuilding,
    project_amount: null,
    room_revenue: null,
    venue_consumption: null,
    resale_product: null,
    extra_item: null,
    other_amount: null,
    addon_amount: null,
    discount_amount: null,
    total_amount: null,
    amount_received: null,
    amount_unpaid: null,
    refund_amount: null,
    self_cancel_fee: null,
    owlting_fee: null,
    booking_source: null,
    source: null,
    ota_order_no: null,
    customer_source: null,
    payment_method: null,
    payment_status: null,
    line_user_id: null,
    door_code: null,
    has_bbq: null,
    has_breakfast: null,
    breakfast_count: null,
    imported_at: "2026-07-06T00:00:00.000Z",
    created_at: "2026-07-06T00:00:00.000Z",
    ...overrides
  };
}

interface LineGroupRow {
  group_id: string;
  joined_at: string | null;
  left_at: string | null;
  last_event_at: string | null;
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

interface ReplyStateRow {
  conversation_id: string;
  status: string;
  claimed_by: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

class FakeD1Database {
  readonly bookings = new Map<string, StoredBooking>();
  readonly cleaningDispatches = new Map<string, CleaningDispatchRow>();
  readonly lineGroups = new Map<string, LineGroupRow>();
  readonly draftInquiries: DraftInquiryRow[] = [];
  readonly notificationLogs: NotificationLogRow[] = [];
  readonly replyStates = new Map<string, ReplyStateRow>();
  readonly replyReviews = new Map<string, Record<string, unknown>>();

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedBooking(row: StoredBooking): void {
    this.bookings.set(row.order_no, clone(row));
  }

  seedCleaningDispatch(row: CleaningDispatchRow): void {
    this.cleaningDispatches.set(row.id, clone(row));
  }

  seedLineGroup(row: LineGroupRow): void {
    this.lineGroups.set(row.group_id, clone(row));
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

    if (normalized.startsWith("update bookings set line_user_id")) {
      const [lineUserId, orderNo] = this.values as [string, string];
      const row = this.db.bookings.get(orderNo);
      if (row) {
        this.db.seedBooking({ ...row, line_user_id: lineUserId });
      }
      return d1Result();
    }

    if (normalized.startsWith("insert into cleaning_dispatches")) {
      const [id, orderNo, building, dispatchDate, hasBbq, hasBreakfast, messageText, createdAt] = this.values as [
        string,
        string,
        string,
        string,
        number,
        number,
        string,
        string
      ];
      this.db.seedCleaningDispatch({
        id,
        order_no: orderNo,
        building,
        dispatch_date: dispatchDate,
        has_bbq: hasBbq,
        has_breakfast: hasBreakfast,
        message_text: messageText,
        status: "draft",
        created_at: createdAt,
        sent_at: null
      });
      return d1Result();
    }

    if (normalized.startsWith("update cleaning_dispatches set dispatch_date")) {
      const [dispatchDate, hasBbq, hasBreakfast, messageText, createdAt, id] = this.values as [
        string,
        number,
        number,
        string,
        string,
        string
      ];
      const row = this.db.cleaningDispatches.get(id);
      if (row) {
        this.db.seedCleaningDispatch({
          ...row,
          dispatch_date: dispatchDate,
          has_bbq: hasBbq,
          has_breakfast: hasBreakfast,
          message_text: messageText,
          created_at: createdAt,
          sent_at: null
        });
      }
      return d1Result();
    }

    if (normalized.startsWith("update cleaning_dispatches set status = 'sent'")) {
      const [sentAt, id] = this.values as [string, string];
      const row = this.db.cleaningDispatches.get(id);
      if (row) {
        this.db.seedCleaningDispatch({
          ...row,
          status: "sent",
          sent_at: sentAt
        });
      }
      return d1Result();
    }

    if (normalized.startsWith("insert into draft_inquiries")) {
      const [id, lineUserId, text, matchedKeyword, createdAt, status] = this.values as [
        string,
        string,
        string,
        string,
        string,
        DraftInquiryRow["status"]
      ];
      this.db.seedDraftInquiry({
        id,
        line_user_id: lineUserId,
        text,
        matched_keyword: matchedKeyword,
        created_at: createdAt,
        status
      });
      return d1Result();
    }

    if (normalized.startsWith("insert into conversation_reply_states")) {
      const [conversationId, status, claimedBy, reason, createdAt, updatedAt] = this.values as [
        string,
        string,
        string | null,
        string | null,
        string,
        string
      ];
      if (normalized.includes("do nothing") && this.db.replyStates.has(conversationId)) {
        return d1Result([], 0);
      }
      const existing = this.db.replyStates.get(conversationId);
      this.db.replyStates.set(conversationId, {
        conversation_id: conversationId,
        status,
        claimed_by: claimedBy,
        reason,
        created_at: existing?.created_at ?? createdAt,
        updated_at: updatedAt
      });
      return d1Result([], 1);
    }

    if (normalized.startsWith("insert into reply_review_items")) {
      const [
        id,
        conversationId,
        sourceMessageId,
        sourceText,
        draftText,
        draftKind,
        status,
        sentAt,
        lineStatus,
        blockedReason,
        finalText,
        annotation,
        createdAt,
        updatedAt
      ] = this.values;
      this.db.replyReviews.set(String(id), {
        id,
        conversation_id: conversationId,
        source_message_id: sourceMessageId,
        source_text: sourceText,
        draft_text: draftText,
        draft_kind: draftKind,
        status,
        decision: null,
        decided_by: null,
        decided_at: null,
        sent_at: sentAt,
        line_status: lineStatus,
        blocked_reason: blockedReason,
        final_text: finalText,
        annotation,
        created_at: createdAt,
        updated_at: updatedAt
      });
      return d1Result([], 1);
    }

    if (normalized.startsWith("update reply_review_items set status = 'sent'")) {
      const [sentAt, lineStatus, finalText, updatedAt, id] = this.values;
      const row = this.db.replyReviews.get(String(id));
      if (row) {
        row.status = "sent";
        row.sent_at = sentAt;
        row.line_status = lineStatus;
        row.final_text = finalText;
        row.blocked_reason = null;
        row.updated_at = updatedAt;
      }
      return d1Result([], row ? 1 : 0);
    }

    if (normalized.startsWith("update reply_review_items set status = 'failed'")) {
      const [lineStatus, blockedReason, updatedAt, id] = this.values;
      const row = this.db.replyReviews.get(String(id));
      if (row) {
        row.status = "failed";
        row.line_status = lineStatus;
        row.blocked_reason = blockedReason;
        row.final_text = null;
        row.updated_at = updatedAt;
      }
      return d1Result([], row ? 1 : 0);
    }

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

    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select value from app_settings where key")) {
      if (String(this.values[0]) === "there_auto_reply_paused") {
        return { value: "0" } as T;
      }
      return null;
    }

    if (normalized.startsWith("select * from bookings where order_no")) {
      return clone(this.db.bookings.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select * from conversation_reply_states where conversation_id")) {
      return clone(this.db.replyStates.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select * from reply_review_items where id")) {
      return clone(this.db.replyReviews.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select group_id from line_groups")) {
      const group = this.db.lineGroups.get(String(this.values[0]));
      return (group && group.left_at === null ? { group_id: group.group_id } : null) as T | null;
    }

    if (normalized.startsWith("select id, status from notification_log where order_no")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row = this.db.notificationLogs.find((item) => item.order_no === orderNo && item.kind === kind && item.target === target);
      return (row ? { id: row.id, status: row.status } : null) as T | null;
    }

    if (normalized.startsWith("select * from cleaning_dispatches where id")) {
      return clone(this.db.cleaningDispatches.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select * from cleaning_dispatches where order_no")) {
      const [orderNo, building] = this.values as [string, string];
      const status = normalized.includes("status = 'sent'") ? "sent" : "draft";
      const row =
        [...this.db.cleaningDispatches.values()]
          .filter((dispatch) => dispatch.order_no === orderNo && dispatch.building === building && dispatch.status === status)
          .sort((a, b) => (b.sent_at ?? b.created_at).localeCompare(a.sent_at ?? a.created_at))[0] ?? null;
      return clone(row) as T | null;
    }

    if (normalized.startsWith("select * from draft_inquiries where line_user_id")) {
      const [lineUserId, text, cutoffIso] = this.values as [string, string, string];
      const row =
        this.db.draftInquiries
          .filter(
            (draft) => draft.line_user_id === lineUserId && draft.text === text && draft.created_at >= cutoffIso
          )
          .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
      return clone(row) as T | null;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from bookings where line_user_id")) {
      const [lineUserId, checkoutDate] = this.values as [string, string];
      return d1Result(
        [...this.db.bookings.values()]
          .filter((row) => row.line_user_id === lineUserId && row.checkout_date === checkoutDate)
          .sort((a, b) => a.order_no.localeCompare(b.order_no)) as T[]
      );
    }

    if (normalized.startsWith("select * from draft_inquiries where status")) {
      const [status] = this.values as [string];
      return d1Result(
        this.db.draftInquiries
          .filter((row) => row.status === status)
          .sort((a, b) => b.created_at.localeCompare(a.created_at)) as T[]
      );
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function pushTargets(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter((call) => String(call[0]).endsWith("/push"))
    .map((call) => {
      const payload = JSON.parse(String((call[1] as RequestInit).body)) as { to: string };
      return payload.to;
    });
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
