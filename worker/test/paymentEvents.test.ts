import { describe, expect, it } from "vitest";
import type { StoredBooking } from "../src/bookings";
import { app } from "../src/index";
import type { LineWebhookBody } from "../src/line/router";
import { createLineSignature } from "../src/line/verify";
import { createPaymentEvent, type PaymentEvent } from "../src/paymentEvents";

const adminToken = "unit-test-token";

describe("payment events", () => {
  it("keeps one payment event when LINE redelivers the same image message", async () => {
    const db = new FakeD1Database();

    const first = await createPaymentEvent(db as unknown as D1Database, {
      id: "evt-first",
      lineUserId: "UimageSender",
      imageMessageId: "image-redelivery",
      receivedAt: "2026-08-09T00:00:00.000Z"
    });
    const second = await createPaymentEvent(db as unknown as D1Database, {
      id: "evt-second",
      lineUserId: "UimageSender",
      imageMessageId: "image-redelivery",
      receivedAt: "2026-08-09T00:00:01.000Z"
    });

    expect(first.id).toBe("evt-first");
    expect(second.id).toBe("evt-first");
    expect([...db.paymentEvents.values()]).toHaveLength(1);
  });

  it("creates a pending payment event when an image webhook is received", async () => {
    const db = new FakeD1Database();
    const body: LineWebhookBody = {
      destination: "Udeadbeefdeadbeefdeadbeefdeadbeef",
      events: [
        {
          type: "message",
          replyToken: "reply-token",
          source: {
            type: "user",
            userId: "UimageSender"
          },
          timestamp: 1700000000000,
          message: {
            id: "image-message-1",
            type: "image",
            contentProvider: {
              type: "line"
            }
          }
        }
      ]
    };
    const rawBody = JSON.stringify(body);
    const secret = "unit-test-channel-secret";
    const signature = await createLineSignature(rawBody, secret);

    const response = await app.request(
      "/line/webhook",
      {
        method: "POST",
        headers: {
          "x-line-signature": signature,
          "content-type": "application/json"
        },
        body: rawBody
      },
      {
        LINE_CHANNEL_SECRET: secret,
        DB: db as unknown as D1Database
      }
    );

    expect(response.status).toBe(200);
    expect([...db.paymentEvents.values()]).toHaveLength(1);
    expect([...db.paymentEvents.values()][0]).toMatchObject({
      line_user_id: "UimageSender",
      image_message_id: "image-message-1",
      status: "pending",
      matched_order_no: null,
      confirmed_at: null,
      confirmed_by: null
    });
  });

  it("confirms a pending event and updates the matched booking payment status", async () => {
    const db = new FakeD1Database();
    db.seedPaymentEvent(paymentEvent({ id: "evt-confirm" }));
    db.seedBooking(booking({ order_no: "OBE123", payment_status: "待結清" }));

    const response = await adminRequest(db, "/admin/payment-events/evt-confirm/confirm", {
      order_no: "OBE123",
      payment_status: "已結清",
      note: "人工核對完成",
      confirmed_by: "manager"
    });
    const json = (await response.json()) as { payment_event: PaymentEvent; booking: StoredBooking };

    expect(response.status).toBe(200);
    expect(json.payment_event).toMatchObject({
      id: "evt-confirm",
      status: "confirmed",
      matched_order_no: "OBE123",
      note: "人工核對完成",
      confirmed_by: "manager"
    });
    expect(json.booking.payment_status).toBe("已結清");
    expect(db.bookings.get("OBE123")?.payment_status).toBe("已結清");
  });

  it("returns 400 for a missing order number and keeps the event pending", async () => {
    const db = new FakeD1Database();
    db.seedPaymentEvent(paymentEvent({ id: "evt-missing-order" }));

    const response = await adminRequest(db, "/admin/payment-events/evt-missing-order/confirm", {
      order_no: "OBE404"
    });

    expect(response.status).toBe(400);
    expect(db.paymentEvents.get("evt-missing-order")?.status).toBe("pending");
    expect(db.paymentEvents.get("evt-missing-order")?.matched_order_no).toBeNull();
  });

  it("returns 400 when confirming an already confirmed event", async () => {
    const db = new FakeD1Database();
    db.seedPaymentEvent(paymentEvent({ id: "evt-already", status: "confirmed", matched_order_no: "OBE123" }));
    db.seedBooking(booking({ order_no: "OBE123", payment_status: "已結清" }));

    const response = await adminRequest(db, "/admin/payment-events/evt-already/confirm", {
      order_no: "OBE123"
    });

    expect(response.status).toBe(400);
  });

  it("rejects a pending event without changing bookings", async () => {
    const db = new FakeD1Database();
    db.seedPaymentEvent(paymentEvent({ id: "evt-reject" }));
    db.seedBooking(booking({ order_no: "OBE123", payment_status: "待結清" }));

    const response = await adminRequest(db, "/admin/payment-events/evt-reject/reject", {
      note: "金額不符"
    });
    const json = (await response.json()) as PaymentEvent;

    expect(response.status).toBe(200);
    expect(json).toMatchObject({
      id: "evt-reject",
      status: "rejected",
      note: "金額不符",
      matched_order_no: null
    });
    expect(db.bookings.get("OBE123")?.payment_status).toBe("待結清");
  });

  it("protects all payment event admin endpoints with X-Admin-Token", async () => {
    const db = new FakeD1Database();
    const missingTokenResponse = await app.request(
      "/admin/payment-events",
      {
        method: "GET"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const wrongTokenResponse = await app.request(
      "/admin/payment-events/evt/reject",
      {
        method: "POST",
        headers: {
          "x-admin-token": "wrong-token",
          "content-type": "application/json"
        },
        body: "{}"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );

    expect(missingTokenResponse.status).toBe(401);
    expect(wrongTokenResponse.status).toBe(401);
  });
});

async function adminRequest(db: FakeD1Database, path: string, body: unknown): Promise<Response> {
  return app.request(
    path,
    {
      method: "POST",
      headers: {
        "x-admin-token": adminToken,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    },
    {
      ADMIN_API_TOKEN: adminToken,
      DB: db as unknown as D1Database
    }
  );
}

function paymentEvent(overrides: Partial<PaymentEvent> = {}): PaymentEvent {
  return {
    id: "evt-1",
    line_user_id: "Uline",
    image_message_id: "image-1",
    status: "pending",
    matched_order_no: null,
    note: null,
    received_at: "2026-07-06T12:00:00.000Z",
    confirmed_at: null,
    confirmed_by: null,
    ...overrides
  };
}

function booking(overrides: Partial<StoredBooking> = {}): StoredBooking {
  return {
    order_no: "OBE123",
    ordered_at: null,
    checkin_date: "2026-07-10",
    checkout_date: "2026-07-11",
    customer_last_name: null,
    customer_first_name: null,
    room_type_raw: null,
    building: null,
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
    payment_status: "待結清",
    line_user_id: null,
    door_code: null,
    has_bbq: null,
    has_breakfast: null,
    breakfast_count: null,
    imported_at: "2026-07-06T12:00:00.000Z",
    created_at: "2026-07-06T12:00:00.000Z",
    ...overrides
  };
}

class FakeD1Database {
  readonly paymentEvents = new Map<string, PaymentEvent>();
  readonly bookings = new Map<string, StoredBooking>();

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  async batch(statements: FakeD1PreparedStatement[]): Promise<D1Result[]> {
    const results: D1Result[] = [];
    for (const statement of statements) {
      results.push(await statement.run());
    }
    return results;
  }

  seedPaymentEvent(event: PaymentEvent): void {
    this.paymentEvents.set(event.id, { ...event });
  }

  seedBooking(row: StoredBooking): void {
    this.bookings.set(row.order_no, { ...row });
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

    if (normalized.startsWith("insert into payment_events")) {
      const [id, lineUserId, imageMessageId, receivedAt] = this.values as string[];
      if ([...this.db.paymentEvents.values()].some((event) => event.image_message_id === imageMessageId)) {
        return d1Result();
      }
      this.db.seedPaymentEvent(
        paymentEvent({
          id,
          line_user_id: lineUserId,
          image_message_id: imageMessageId,
          received_at: receivedAt
        })
      );
      return d1Result();
    }

    if (normalized.startsWith("update payment_events set status = 'confirmed'")) {
      const [orderNo, note, confirmedAt, confirmedBy, id] = this.values as [string, string | null, string, string, string];
      const event = this.db.paymentEvents.get(id);
      if (event) {
        this.db.seedPaymentEvent({
          ...event,
          status: "confirmed",
          matched_order_no: orderNo,
          note,
          confirmed_at: confirmedAt,
          confirmed_by: confirmedBy
        });
      }
      return d1Result();
    }

    if (normalized.startsWith("update bookings set payment_status")) {
      const [paymentStatus, orderNo] = this.values as string[];
      const row = this.db.bookings.get(orderNo);
      if (row) {
        this.db.seedBooking({
          ...row,
          payment_status: paymentStatus
        });
      }
      return d1Result();
    }

    if (normalized.startsWith("update payment_events set status = 'rejected'")) {
      const [note, id] = this.values as [string | null, string];
      const event = this.db.paymentEvents.get(id);
      if (event) {
        this.db.seedPaymentEvent({
          ...event,
          status: "rejected",
          note
        });
      }
      return d1Result();
    }

    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from payment_events where id")) {
      return clone(this.db.paymentEvents.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select * from payment_events where image_message_id")) {
      const imageMessageId = String(this.values[0]);
      const event = [...this.db.paymentEvents.values()]
        .filter((row) => row.image_message_id === imageMessageId)
        .sort((a, b) => a.received_at.localeCompare(b.received_at))[0];
      return clone(event ?? null) as T | null;
    }

    if (normalized.startsWith("select * from bookings where order_no")) {
      return clone(this.db.bookings.get(String(this.values[0])) ?? null) as T | null;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from payment_events where status")) {
      const status = String(this.values[0]);
      return d1Result(
        [...this.db.paymentEvents.values()]
          .filter((event) => event.status === status)
          .sort((a, b) => b.received_at.localeCompare(a.received_at)) as T[]
      );
    }

    if (normalized.startsWith("select * from payment_events order by received_at")) {
      return d1Result(
        [...this.db.paymentEvents.values()].sort((a, b) => b.received_at.localeCompare(a.received_at)) as T[]
      );
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result<T = unknown>(results: T[] = []): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      served_by: "fake",
      duration: 0,
      changes: 1,
      last_row_id: 0,
      changed_db: true,
      size_after: 0,
      rows_read: 0,
      rows_written: 1
    }
  };
}

function clone<T>(value: T): T {
  return value === null ? value : JSON.parse(JSON.stringify(value));
}
