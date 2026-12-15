import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { handleImageMessage } from "../src/handlers/image";
import type { LineMessageEvent, WaitUntilContext } from "../src/line/router";
import type { PaymentEvent } from "../src/paymentEvents";

describe("payment screenshot manager notification log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("records a skipped payment_event notification_log when manager target is not configured", async () => {
    const db = new FakeD1Database();

    const result = await handleImageMessage(imageEvent(), env(db), detachedCtx());

    expect(result).toMatchObject({ handled: true, kind: "image" });
    expect(db.paymentEvents).toHaveLength(1);
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({
        kind: "payment_event",
        target: "MANAGER_NOTIFY_TARGET_not_configured",
        status: "skipped",
        error: "MANAGER_NOTIFY_TARGET_not_configured"
      })
    ]);
  });

  it("records separate skipped payment_event rows by image message id when payment events are not created", async () => {
    const db = new FakeD1Database();

    await handleImageMessage(imageEvent({ source: { type: "user" }, message: { ...imageEvent().message, id: "image-skip-1" } }), env(db), detachedCtx());
    await handleImageMessage(imageEvent({ source: { type: "user" }, message: { ...imageEvent().message, id: "image-skip-2" } }), env(db), detachedCtx());

    const skippedLogs = db.notificationLogs.filter((row) => row.error === "payment_event_skipped_missing_line_user_id");
    expect(db.paymentEvents).toHaveLength(0);
    expect(skippedLogs).toHaveLength(2);
    expect(skippedLogs.map((row) => row.order_no)).toEqual([
      "skipped:payment_event:payment_event_skipped_missing_line_user_id:image-skip-1",
      "skipped:payment_event:payment_event_skipped_missing_line_user_id:image-skip-2"
    ]);
    expect(skippedLogs.every((row) => row.status === "skipped" && row.target === "payment_event_skipped_missing_line_user_id")).toBe(true);
  });

  it("records separate failed payment_event rows for separate screenshots in the same hour", async () => {
    const db = new FakeD1Database();

    await handleImageMessage(imageEvent({ message: { ...imageEvent().message, id: "image-message-1" } }), env(db), detachedCtx());
    await handleImageMessage(imageEvent({ message: { ...imageEvent().message, id: "image-message-2" } }), env(db), detachedCtx());

    const failureLogs = db.notificationLogs.filter(
      (row) => row.kind === "payment_event" && row.error === "MANAGER_NOTIFY_TARGET_not_configured"
    );
    expect(db.paymentEvents).toHaveLength(2);
    expect(failureLogs).toHaveLength(2);
    expect(new Set(failureLogs.map((row) => row.order_no)).size).toBe(2);
    expect(failureLogs.every((row) => row.order_no.startsWith("skipped:payment_event:MANAGER_NOTIFY_TARGET_not_configured:"))).toBe(
      true
    );
  });

  it("records failed payment_event rows when manager push fails", async () => {
    const db = new FakeD1Database();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad request", { status: 400 })));

    await handleImageMessage(imageEvent(), env(db, { managerTarget: "Umanager", lineToken: "line-token" }), detachedCtx());

    expect(db.paymentEvents).toHaveLength(1);
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "payment_event",
          target: "Umanager",
          status: "failed",
          error: "line_push_400"
        }),
      ])
    );
  });

  it("records a sent payment_event notification_log when manager push succeeds", async () => {
    const db = new FakeD1Database();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    await handleImageMessage(imageEvent(), env(db, { managerTarget: "Umanager", lineToken: "line-token" }), detachedCtx());

    expect(db.paymentEvents).toHaveLength(1);
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({
        kind: "payment_event",
        target: "Umanager",
        status: "sent",
        error: null
      })
    ]);
  });

  it("keeps the payment screenshot flow handled when failure logging itself fails", async () => {
    const db = new FakeD1Database({ failNotConfiguredLog: true });

    await expect(handleImageMessage(imageEvent(), env(db), detachedCtx())).resolves.toMatchObject({
      handled: true,
      kind: "image"
    });
    expect(db.paymentEvents).toHaveLength(1);
    expect(db.notificationLogs).toHaveLength(0);
  });
});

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

class FakeD1Database {
  readonly paymentEvents: PaymentEvent[] = [];
  readonly notificationLogs: NotificationLogRow[] = [];
  readonly inboxIds = new Set<string>();

  constructor(private readonly options: { failNotConfiguredLog?: boolean } = {}) {}

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql, this.options);
  }
}

class FakeD1PreparedStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: FakeD1Database,
    private readonly sql: string,
    private readonly options: { failNotConfiguredLog?: boolean }
  ) {}

  bind(...values: unknown[]): FakeD1PreparedStatement {
    this.values = values;
    return this;
  }

  async run(): Promise<D1Result> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("insert into payment_events")) {
      const [id, lineUserId, imageMessageId, receivedAt] = this.values as string[];
      this.db.paymentEvents.push(paymentEvent({ id, line_user_id: lineUserId, image_message_id: imageMessageId, received_at: receivedAt }));
      return d1Result();
    }

    if (normalized.startsWith("insert into notification_log") || normalized.startsWith("insert or ignore into notification_log")) {
      if (this.options.failNotConfiguredLog && normalized.startsWith("insert or ignore into notification_log")) {
        throw new Error("simulated notification_log insert failure");
      }
      const [id, orderNo, kind, target, sentAt, updatedAt, payloadPreview, status, error] = this.values as [
        string,
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        NotificationLogRow["status"],
        string | null
      ];
      if (
        normalized.startsWith("insert or ignore into notification_log") &&
        this.db.notificationLogs.some((row) => row.order_no === orderNo && row.kind === kind && row.target === target)
      ) {
        return d1Result([], 0);
      }
      this.db.notificationLogs.push({
        id,
        order_no: orderNo,
        kind,
        target,
        sent_at: sentAt,
        updated_at: updatedAt ?? sentAt,
        payload_preview: payloadPreview,
        status,
        error
      });
      return d1Result();
    }

    if (normalized.startsWith("update notification_log")) {
      const [sentAt, updatedAt, payloadPreview, status, error, id] = this.values as [
        string,
        string | null,
        string | null,
        NotificationLogRow["status"],
        string | null,
        string
      ];
      const row = this.db.notificationLogs.find((item) => item.id === id);
      if (row) {
        row.sent_at = sentAt;
        row.updated_at = updatedAt ?? sentAt;
        row.payload_preview = payloadPreview;
        row.status = status;
        row.error = error;
      }
      return d1Result();
    }

    if (normalized.startsWith("insert or ignore into there_inbox")) {
      const id = String(this.values[0]);
      if (this.db.inboxIds.has(id)) {
        return d1Result([], 0);
      }
      this.db.inboxIds.add(id);
      return d1Result();
    }

    if (normalized.startsWith("update there_inbox set status=?")) {
      return d1Result();
    }

    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("select id, status from notification_log")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row = this.db.notificationLogs.find((item) => item.order_no === orderNo && item.kind === kind && item.target === target);
      return (row ? { id: row.id, status: row.status } : null) as T | null;
    }
    if (normalized.startsWith("select * from payment_events where id")) {
      const id = String(this.values[0]);
      return (this.db.paymentEvents.find((event) => event.id === id) ?? null) as T | null;
    }
    if (normalized.startsWith("select value from app_settings")) {
      const key = String(this.values[0]);
      if (key === "there_reply_allowlist") return { value: "" } as T;
      if (key === "there_auto_reply_paused") return { value: "0" } as T;
      return null;
    }
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("select status from notification_log")) {
      return d1Result([] as T[]);
    }
    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function env(
  db: FakeD1Database,
  options: { managerTarget?: string; lineToken?: string } = {}
): Env {
  return {
    DB: db as unknown as D1Database,
    MANAGER_NOTIFY_TARGET: options.managerTarget,
    LINE_CHANNEL_ACCESS_TOKEN: options.lineToken,
    NOTIFICATION_RETRY_DELAYS_MS: "0,0,0"
  };
}

function imageEvent(overrides: Partial<LineMessageEvent> = {}): LineMessageEvent {
  return {
    type: "message",
    source: {
      type: "user",
      userId: "Uguest"
    },
    timestamp: 1700000000000,
    message: {
      id: "image-message-1",
      type: "image",
      contentProvider: {
        type: "line"
      }
    },
    ...overrides
  };
}

function paymentEvent(overrides: Partial<PaymentEvent>): PaymentEvent {
  return {
    id: "payment-event-1",
    line_user_id: "Uguest",
    image_message_id: "image-message-1",
    status: "pending",
    matched_order_no: null,
    note: null,
    received_at: "2026-07-29T00:00:00.000Z",
    confirmed_at: null,
    confirmed_by: null,
    ...overrides
  };
}

function detachedCtx(): WaitUntilContext {
  return {
    waitUntil: vi.fn()
  };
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
      changed_db: changes > 0,
      size_after: 0,
      rows_read: 0,
      rows_written: changes
    }
  };
}
