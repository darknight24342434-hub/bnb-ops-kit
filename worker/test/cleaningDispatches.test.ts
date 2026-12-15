import { describe, expect, it, vi } from "vitest";
import type { StoredBooking } from "../src/bookings";
import { generateCleaningDispatchMessage, resolveCleaningBuilding } from "../src/cleaningTemplates";
import { app } from "../src/index";

const adminToken = "unit-test-token";
const expectedBuildingOneMessage = `7/5
一館(有烤肉/無早餐)
1樓含外圍-600
四樓餐廳-600
火鍋設備/一般餐具設備清潔
露台-100
2樓-小房250+大房350
3樓-小房250+大房350
樓梯/電梯-300`;

describe("cleaning dispatch message templates", () => {
  it("generates the exact building one dispatch text for bbq without breakfast", () => {
    expect(
      generateCleaningDispatchMessage({
        building: "一館",
        dispatchDate: "2026-07-05",
        hasBbq: true,
        hasBreakfast: false
      })
    ).toBe(expectedBuildingOneMessage);
  });

  it("includes the building three total fee line and bed teardown item", () => {
    const message = generateCleaningDispatchMessage({
      building: "三館",
      dispatchDate: "2026-07-05",
      hasBbq: true,
      hasBreakfast: false
    });

    expect(message).toContain("3400元(有烤肉/無早餐)");
    expect(message).toContain("拆床-200");
  });

  it("maps 範例三館 to the building three template with total fee", () => {
    const building = resolveCleaningBuilding("範例三館");
    const message = generateCleaningDispatchMessage({
      building,
      dispatchDate: "2026-07-05",
      hasBbq: false,
      hasBreakfast: false
    });

    expect(building).toBe("三館");
    expect(message).toContain("三館(無烤肉/無早餐)");
    expect(message).toContain("3400元(無烤肉/無早餐)");
  });

  it("maps 範例四館 to the building four template", () => {
    const building = resolveCleaningBuilding("範例四館");
    const message = generateCleaningDispatchMessage({
      building,
      dispatchDate: "2026-07-05",
      hasBbq: false,
      hasBreakfast: false
    });

    expect(building).toBe("四館");
    expect(message).toContain("四館(無烤肉/無早餐)");
    expect(message).toContain("4樓餐廳-600");
    expect(message).not.toContain("3400元");
  });

  it("omits bbq-conditioned cleaning items when bbq is false", () => {
    const message = generateCleaningDispatchMessage({
      building: "二館",
      dispatchDate: "2026-07-05",
      hasBbq: false,
      hasBreakfast: false
    });

    expect(message).not.toContain("烤肉設備/一般餐具設備清潔");
  });

  it("throws a clear error for unknown buildings", () => {
    expect(() => resolveCleaningBuilding("未知館別")).toThrow("無法辨識館別");
  });
});

describe("cleaning dispatch admin endpoints", () => {
  it("generates a draft dispatch, lists it, and overwrites the same order draft", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE123",
        building: "範例一館",
        room_type_raw: "範例一館-範例風格一 包棟",
        checkout_date: "2026-07-05"
      })
    );

    const firstResponse = await adminJson(db, "/admin/cleaning-dispatches/generate", {
      order_no: "OBE123",
      has_bbq: true,
      has_breakfast: false
    });
    const firstJson = (await firstResponse.json()) as CleaningDispatchRow;

    expect(firstResponse.status).toBe(201);
    expect(firstJson).toMatchObject({
      order_no: "OBE123",
      building: "一館",
      dispatch_date: "2026-07-05",
      has_bbq: 1,
      has_breakfast: 0,
      message_text: expectedBuildingOneMessage,
      status: "draft"
    });

    const listResponse = await app.request(
      "/admin/cleaning-dispatches?status=draft",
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
    const listJson = (await listResponse.json()) as CleaningDispatchRow[];

    expect(listResponse.status).toBe(200);
    expect(listJson).toHaveLength(1);

    const secondResponse = await adminJson(db, "/admin/cleaning-dispatches/generate", {
      order_no: "OBE123",
      has_bbq: false,
      has_breakfast: false,
      dispatch_date: "2026-07-06"
    });
    const secondJson = (await secondResponse.json()) as CleaningDispatchRow;

    expect(secondResponse.status).toBe(200);
    expect(db.cleaningDispatches).toHaveLength(1);
    expect(secondJson.id).toBe(firstJson.id);
    expect(secondJson.dispatch_date).toBe("2026-07-06");
    expect(secondJson.message_text).toContain("一館(無烤肉/無早餐)");
  });

  it("returns 400 when order_no does not exist", async () => {
    const db = new FakeD1Database();

    const response = await adminJson(db, "/admin/cleaning-dispatches/generate", {
      order_no: "OBE404",
      has_bbq: true,
      has_breakfast: false
    });

    expect(response.status).toBe(400);
  });

  it("returns 400 when an admin JSON body is malformed", async () => {
    const db = new FakeD1Database();

    const response = await app.request(
      "/admin/cleaning-dispatches/generate",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken,
          "content-type": "application/json"
        },
        body: "{\"order_no\":"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const json = (await response.json()) as { ok: false; error: string };

    expect(response.status).toBe(400);
    expect(json).toEqual({ ok: false, error: "invalid_json" });
  });

  it("does not mark sent when CLEANING_GROUP_TARGET is not configured", async () => {
    const db = new FakeD1Database();
    db.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-draft", status: "draft" }));

    const response = await adminJson(db, "/admin/cleaning-dispatches/dispatch-draft/send", {});
    const json = (await response.json()) as { ok: false; error: string; message: string };

    expect(response.status).toBe(200);
    expect(json).toEqual({
      ok: false,
      error: "cleaning_group_not_configured",
      message: "cleaning dispatch was not sent: CLEANING_GROUP_TARGET_not_configured"
    });
    expect(db.cleaningDispatches.get("dispatch-draft")?.status).toBe("draft");
    expect(db.cleaningDispatches.get("dispatch-draft")?.sent_at).toBeNull();
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({
        kind: "cleaning_dispatch",
        target: "CLEANING_GROUP_TARGET_not_configured",
        status: "skipped",
        error: "CLEANING_GROUP_TARGET_not_configured"
      })
    ]);
  });

  it("reports sent when LINE accepted a manual dispatch even if mark-sent write fails", async () => {
    const db = new FakeD1Database();
    db.failMarkSent = true;
    db.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-mark-fail", status: "draft" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    const response = await app.request(
      "/admin/cleaning-dispatches/dispatch-mark-fail/send",
      { method: "POST", headers: { "x-admin-token": adminToken, "content-type": "application/json" }, body: "{}" },
      {
        ADMIN_API_TOKEN: adminToken,
        CLEANING_GROUP_TARGET: "Ucleaning",
        LINE_CHANNEL_ACCESS_TOKEN: "line-token",
        DB: db as unknown as D1Database
      }
    );
    const json = (await response.json()) as { ok: true; sent: true; mark_sent_failed: true };

    expect(response.status).toBe(200);
    expect(json).toMatchObject({ ok: true, sent: true, mark_sent_failed: true });
    expect(db.cleaningDispatches.get("dispatch-mark-fail")?.status).toBe("draft");
  });

  it("does not return 502 when notification_log says a draft dispatch was already sent", async () => {
    const db = new FakeD1Database();
    db.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-already-sent", status: "draft" }));
    db.seedNotificationLog({
      id: "log-cleaning-sent",
      order_no: "OBE123",
      kind: "cleaning_dispatch",
      target: "Ucleaning",
      sent_at: "2026-07-06T00:01:00.000Z",
      updated_at: "2026-07-06T00:01:00.000Z",
      payload_preview: expectedBuildingOneMessage.slice(0, 500),
      status: "sent",
      error: null
    });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.request(
      "/admin/cleaning-dispatches/dispatch-already-sent/send",
      { method: "POST", headers: { "x-admin-token": adminToken, "content-type": "application/json" }, body: "{}" },
      {
        ADMIN_API_TOKEN: adminToken,
        CLEANING_GROUP_TARGET: "Ucleaning",
        LINE_CHANNEL_ACCESS_TOKEN: "line-token",
        DB: db as unknown as D1Database
      }
    );
    const json = (await response.json()) as { ok: false; sent: false; already_sent: true; error: string; message: string };

    expect(response.status).toBe(200);
    expect(json).toEqual({
      ok: false,
      sent: false,
      already_sent: true,
      error: "cleaning_dispatch_already_sent",
      message: "cleaning dispatch was not sent again because notification_log already records a successful send"
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.cleaningDispatches.get("dispatch-already-sent")?.status).toBe("draft");
  });

  it("returns 400 when sending a dispatch that is already sent", async () => {
    const db = new FakeD1Database();
    db.seedCleaningDispatch(
      cleaningDispatch({
        id: "dispatch-sent",
        status: "sent",
        sent_at: "2026-07-06T00:00:00.000Z"
      })
    );

    const response = await adminJson(db, "/admin/cleaning-dispatches/dispatch-sent/send", {});

    expect(response.status).toBe(400);
  });

  it("protects all cleaning dispatch admin endpoints with X-Admin-Token", async () => {
    const db = new FakeD1Database();
    const missingGenerateToken = await app.request(
      "/admin/cleaning-dispatches/generate",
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
    const wrongGenerateToken = await app.request(
      "/admin/cleaning-dispatches/generate",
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
    const missingListToken = await app.request(
      "/admin/cleaning-dispatches",
      {
        method: "GET"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const wrongListToken = await app.request(
      "/admin/cleaning-dispatches",
      {
        method: "GET",
        headers: {
          "x-admin-token": "wrong-token"
        }
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const missingSendToken = await app.request(
      "/admin/cleaning-dispatches/dispatch/send",
      {
        method: "POST"
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );
    const wrongSendToken = await app.request(
      "/admin/cleaning-dispatches/dispatch/send",
      {
        method: "POST",
        headers: {
          "x-admin-token": "wrong-token"
        }
      },
      {
        ADMIN_API_TOKEN: adminToken,
        DB: db as unknown as D1Database
      }
    );

    expect(missingGenerateToken.status).toBe(401);
    expect(wrongGenerateToken.status).toBe(401);
    expect(missingListToken.status).toBe(401);
    expect(wrongListToken.status).toBe(401);
    expect(missingSendToken.status).toBe(401);
    expect(wrongSendToken.status).toBe(401);
  });
});

async function adminJson(db: FakeD1Database, path: string, body: unknown): Promise<Response> {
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

function booking(overrides: Partial<StoredBooking> = {}): StoredBooking {
  return {
    order_no: "OBE123",
    ordered_at: null,
    checkin_date: "2026-07-04",
    checkout_date: "2026-07-05",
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
    imported_at: "2026-07-06T00:00:00.000Z",
    created_at: "2026-07-06T00:00:00.000Z",
    ...overrides
  };
}

function cleaningDispatch(overrides: Partial<CleaningDispatchRow> = {}): CleaningDispatchRow {
  return {
    id: "dispatch-1",
    order_no: "OBE123",
    building: "一館",
    dispatch_date: "2026-07-05",
    has_bbq: 1,
    has_breakfast: 0,
    message_text: expectedBuildingOneMessage,
    status: "draft",
    created_at: "2026-07-06T00:00:00.000Z",
    sent_at: null,
    ...overrides
  };
}

class FakeD1Database {
  readonly bookings = new Map<string, StoredBooking>();
  readonly cleaningDispatches = new Map<string, CleaningDispatchRow>();
  readonly notificationLogs: NotificationLogRow[] = [];
  failMarkSent = false;

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedBooking(row: StoredBooking): void {
    this.bookings.set(row.order_no, clone(row));
  }

  seedCleaningDispatch(row: CleaningDispatchRow): void {
    this.cleaningDispatches.set(row.id, clone(row));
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
      if (this.db.failMarkSent) {
        throw new Error("D1_ERROR: mark sent failed");
      }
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

    if (normalized.startsWith("insert into notification_log") || normalized.startsWith("insert or ignore into notification_log")) {
      const [id, orderNo, kind, target, sentAt, updatedAt, payloadPreview, status, error] = this.values as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string | undefined,
        string | null | undefined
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
        status: status ?? "sent",
        error: error ?? null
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

    if (normalized.startsWith("select * from cleaning_dispatches where order_no")) {
      const [orderNo, building] = this.values as [string, string];
      const row =
        [...this.db.cleaningDispatches.values()]
          .filter((dispatch) => dispatch.order_no === orderNo && dispatch.building === building && dispatch.status === "draft")
          .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
      return clone(row) as T | null;
    }

    if (normalized.startsWith("select * from cleaning_dispatches where id")) {
      return clone(this.db.cleaningDispatches.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select id, status from notification_log where order_no")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row =
        this.db.notificationLogs.find((log) => log.order_no === orderNo && log.kind === kind && log.target === target) ??
        null;
      return (row ? { id: row.id, status: row.status ?? "sent" } : null) as T | null;
    }

    if (normalized.startsWith("select id from notification_log where order_no")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row =
        this.db.notificationLogs.find((log) => log.order_no === orderNo && log.kind === kind && log.target === target) ??
        null;
      return (row ? { id: row.id } : null) as T | null;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from cleaning_dispatches where status")) {
      const status = String(this.values[0]);
      return d1Result(
        [...this.db.cleaningDispatches.values()]
          .filter((dispatch) => dispatch.status === status)
          .sort((a, b) => b.created_at.localeCompare(a.created_at)) as T[]
      );
    }

    if (normalized.startsWith("select * from cleaning_dispatches order by created_at")) {
      return d1Result(
        [...this.db.cleaningDispatches.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)) as T[]
      );
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

interface CleaningDispatchRow {
  id: string;
  order_no: string;
  building: string;
  dispatch_date: string;
  has_bbq: number;
  has_breakfast: number;
  message_text: string;
  status: "draft" | "sent";
  created_at: string;
  sent_at: string | null;
}

interface NotificationLogRow {
  id: string;
  order_no: string;
  kind: string;
  target: string;
  sent_at: string;
  updated_at?: string;
  payload_preview: string | null;
  status?: string;
  error?: string | null;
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
