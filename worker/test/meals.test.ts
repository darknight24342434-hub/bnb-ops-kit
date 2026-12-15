import { describe, expect, it } from "vitest";
import {
  D1BookingStore,
  importBookingsToStore,
  type Booking,
  type StoredBooking
} from "../src/bookings";
import { app } from "../src/index";

const adminToken = "unit-test-token";

describe("booking meal fields", () => {
  it("sets meals and returns them from the admin bookings list", async () => {
    const db = new FakeD1Database();
    db.seedBooking(storedBooking({ order_no: "OBE123" }));

    const response = await adminPost(db, "/admin/bookings/OBE123/meals", {
      has_bbq: true,
      has_breakfast: false,
      breakfast_count: 8
    });
    const json = (await response.json()) as StoredBooking;

    expect(response.status).toBe(200);
    expect(json).toMatchObject({
      order_no: "OBE123",
      has_bbq: 1,
      has_breakfast: 0,
      breakfast_count: 8
    });

    const listResponse = await app.request(
      "/admin/bookings",
      {
        method: "GET",
        headers: {
          "x-admin-token": adminToken
        }
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const listPayload = (await listResponse.json()) as { role: string; bookings: StoredBooking[] };
    const listJson = listPayload.bookings;

    expect(listResponse.status).toBe(200);
    expect(listPayload.role).toBe("admin");
    expect(listJson).toHaveLength(1);
    expect(listJson[0]).toMatchObject({
      order_no: "OBE123",
      has_bbq: 1,
      has_breakfast: 0,
      breakfast_count: 8
    });
  });

  it("updates only the provided meal fields", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      storedBooking({
        order_no: "OBE123",
        has_bbq: 1,
        has_breakfast: 0,
        breakfast_count: 8
      })
    );

    const response = await adminPost(db, "/admin/bookings/OBE123/meals", {
      has_breakfast: true,
      breakfast_count: null
    });
    const json = (await response.json()) as StoredBooking;

    expect(response.status).toBe(200);
    expect(json).toMatchObject({
      order_no: "OBE123",
      has_bbq: 1,
      has_breakfast: 1,
      breakfast_count: null
    });
  });

  it("does not clear manual fields on repeated booking imports while updating source fields", async () => {
    const db = new FakeD1Database();
    const store = new D1BookingStore(db as unknown as D1Database);

    await importBookingsToStore(
      store,
      [
        bookingInput({
          total_amount: 1000,
          booking_source: "手動訂單",
          source: "手動訂單",
          customer_source: "app"
        })
      ],
      "2026-07-07T01:00:00.000Z"
    );
    db.seedBooking({
      ...db.requiredBooking("OBE123"),
      line_user_id: "Uline",
      door_code: "2468",
      has_bbq: 1,
      has_breakfast: 0,
      breakfast_count: 8
    });

    await importBookingsToStore(
      store,
      [
        bookingInput({
          total_amount: 2000,
          booking_source: "官網訂單",
          source: "官網訂單",
          customer_source: null
        })
      ],
      "2026-07-07T02:00:00.000Z"
    );
    const row = db.requiredBooking("OBE123");

    expect(db.lastUpsertSql).toContain("line_user_id=coalesce(bookings.line_user_id, excluded.line_user_id)");
    expect(db.lastUpsertSql).toContain("door_code=coalesce(bookings.door_code, excluded.door_code)");
    expect(db.lastUpsertSql).toContain("has_bbq=coalesce(bookings.has_bbq, excluded.has_bbq)");
    expect(db.lastUpsertSql).toContain("has_breakfast=coalesce(bookings.has_breakfast, excluded.has_breakfast)");
    expect(db.lastUpsertSql).toContain(
      "breakfast_count=coalesce(bookings.breakfast_count, excluded.breakfast_count)"
    );
    expect(db.lastUpsertSql).not.toContain("booking_source=coalesce");
    expect(db.lastUpsertSql).not.toContain("customer_source=coalesce");
    expect(row).toMatchObject({
      line_user_id: "Uline",
      door_code: "2468",
      has_bbq: 1,
      has_breakfast: 0,
      breakfast_count: 8,
      booking_source: "官網訂單",
      source: "官網訂單",
      customer_source: null,
      total_amount: 2000,
      imported_at: "2026-07-07T02:00:00.000Z",
      created_at: "2026-07-07T01:00:00.000Z"
    });
  });

  it("protects the meals endpoint and returns expected errors", async () => {
    const db = new FakeD1Database();
    db.seedBooking(storedBooking({ order_no: "OBE123" }));

    const missingTokenResponse = await app.request(
      "/admin/bookings/OBE123/meals",
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: "{}"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const missingBookingResponse = await adminPost(db, "/admin/bookings/OBE404/meals", {
      has_bbq: false
    });
    const badJsonResponse = await app.request(
      "/admin/bookings/OBE123/meals",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken,
          "content-type": "application/json"
        },
        body: "{\"has_bbq\":"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const badJson = (await badJsonResponse.json()) as { ok: false; error: string };

    expect(missingTokenResponse.status).toBe(401);
    expect(missingBookingResponse.status).toBe(404);
    expect(badJsonResponse.status).toBe(400);
    expect(badJson).toEqual({ ok: false, error: "invalid_json" });
  });
});

async function adminPost(db: FakeD1Database, path: string, body: unknown): Promise<Response> {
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

function bookingInput(overrides: Partial<Booking> = {}): Booking {
  const row: Booking = {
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
    payment_status: null,
    line_user_id: null,
    door_code: null,
    has_bbq: null,
    has_breakfast: null,
    breakfast_count: null
  };
  return Object.assign(row, overrides);
}

function storedBooking(overrides: Partial<StoredBooking> = {}): StoredBooking {
  const row: StoredBooking = {
    ...bookingInput(),
    imported_at: "2026-07-07T00:00:00.000Z",
    created_at: "2026-07-07T00:00:00.000Z"
  };
  return Object.assign(row, overrides);
}

class FakeD1Database {
  readonly bookings = new Map<string, StoredBooking>();
  lastUpsertSql = "";

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedBooking(row: StoredBooking): void {
    this.bookings.set(row.order_no, clone(row));
  }

  requiredBooking(orderNo: string): StoredBooking {
    const row = this.bookings.get(orderNo);
    if (!row) {
      throw new Error(`Missing booking ${orderNo}`);
    }
    return row;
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

    if (normalized.startsWith("insert into bookings")) {
      this.db.lastUpsertSql = normalized;
      const inserted = rowFromInsert(this.sql, this.values);
      const existing = this.db.bookings.get(inserted.order_no);

      if (!existing) {
        this.db.seedBooking(inserted);
        return d1Result();
      }

      const existingRecord = existing as unknown as Record<string, unknown>;
      const insertedRecord = inserted as unknown as Record<string, unknown>;
      const next = { ...existingRecord };
      for (const column of parseInsertColumns(this.sql)) {
        if (column === "order_no" || column === "created_at") {
          continue;
        }

        const hasPreserveClause = normalized.includes(`${column}=coalesce(bookings.${column}, excluded.${column})`);
        next[column] = hasPreserveClause ? (existingRecord[column] ?? insertedRecord[column]) : insertedRecord[column];
      }

      this.db.seedBooking(next as unknown as StoredBooking);
      return d1Result();
    }

    if (normalized.startsWith("update bookings set")) {
      const columns = parseUpdateColumns(this.sql);
      const orderNo = String(this.values[columns.length]);
      const row = this.db.bookings.get(orderNo);

      if (row) {
        const next = { ...row } as Record<string, unknown>;
        columns.forEach((column, index) => {
          next[column] = this.values[index];
        });
        this.db.seedBooking(next as unknown as StoredBooking);
      }

      return d1Result();
    }

    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select created_at from bookings where order_no")) {
      const row = this.db.bookings.get(String(this.values[0]));
      return (row ? { created_at: row.created_at } : null) as T | null;
    }

    if (normalized.startsWith("select * from bookings where order_no")) {
      return clone(this.db.bookings.get(String(this.values[0])) ?? null) as T | null;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from bookings order by checkin_date")) {
      return d1Result(
        [...this.db.bookings.values()].sort(
          (a, b) => (a.checkin_date ?? "").localeCompare(b.checkin_date ?? "") || a.order_no.localeCompare(b.order_no)
        ) as T[]
      );
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function rowFromInsert(sql: string, values: unknown[]): StoredBooking {
  const row: Record<string, unknown> = {};
  parseInsertColumns(sql).forEach((column, index) => {
    row[column] = values[index];
  });
  return row as unknown as StoredBooking;
}

function parseInsertColumns(sql: string): string[] {
  const match = sql.match(/insert\s+into\s+bookings\s+\(([^)]+)\)/i);
  if (!match) {
    throw new Error(`Could not parse insert columns: ${sql}`);
  }
  return match[1].split(",").map((column) => column.trim());
}

function parseUpdateColumns(sql: string): string[] {
  const match = sql.match(/update\s+bookings\s+set\s+(.+)\s+where\s+order_no\s*=\s*\?/i);
  if (!match) {
    throw new Error(`Could not parse update columns: ${sql}`);
  }
  return match[1].split(",").map((assignment) => assignment.split("=")[0].trim());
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
