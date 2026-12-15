import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTO_DISPATCH_CRON, runAutoDispatchJob } from "../src/autoDispatch";
import type { StoredBooking } from "../src/bookings";
import { CLEANING_TEMPLATES } from "../src/cleaningTemplates";
import { scheduled } from "../src/index";

const lineToken = "line-token";
const todayAtTaipei08 = new Date("2026-07-07T00:00:00.000Z");
const knownBuilding = Object.keys(CLEANING_TEMPLATES)[0];

describe("auto cleaning dispatch cron", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("runs from the 08:00 Taipei cron, pushes to a connected cleaning group, and remains idempotent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(todayAtTaipei08);
    const db = new FakeD1Database();
    db.seedLineGroup({ group_id: "Ccleaning", joined_at: "2026-07-06T00:00:00.000Z", left_at: null, last_event_at: null });
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkout_date: "2026-07-07",
        has_bbq: 1,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await scheduled({ cron: AUTO_DISPATCH_CRON } as ScheduledController, env(db, { CLEANING_GROUP_TARGET: "Ccleaning" }));
    const secondSummary = await runAutoDispatchJob(
      env(db, { CLEANING_GROUP_TARGET: "Ccleaning" }),
      todayAtTaipei08
    );

    const dispatches = [...db.cleaningDispatches.values()];
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      order_no: "OBE53650100026061602",
      status: "sent",
      sent_at: "2026-07-07T00:00:00.000Z"
    });
    expect(pushTargets(fetchMock)).toEqual(["Ccleaning"]);
    expect(pushTexts(fetchMock)).toHaveLength(1);
    expect(pushTexts(fetchMock)[0]).not.toContain("@");
    expect(secondSummary?.skippedAlreadySent).toBe(1);
    expect(pushTexts(fetchMock)).toHaveLength(1);
  });

  it("skips missing meal flags and sends one manager digest without creating a dispatch", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061603",
        checkout_date: "2026-07-07",
        has_bbq: null,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const summary = await runAutoDispatchJob(env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), todayAtTaipei08);

    expect(summary?.missingMeals).toEqual(["OBE53650100026061603"]);
    expect(summary?.managerDigest).toBe("sent");
    expect(db.cleaningDispatches).toHaveLength(0);
    expect(pushTargets(fetchMock)).toEqual(["Umanager"]);
    expect(pushTexts(fetchMock)[0]).toContain("OBE53650100026061603");
    expect(db.notificationLogs).toHaveLength(2);
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order_no: "skipped:cleaning_dispatch:CLEANING_GROUP_TARGET_not_configured:2026-07-07T00",
          kind: "cleaning_dispatch",
          target: "CLEANING_GROUP_TARGET_not_configured",
          status: "skipped"
        }),
        expect.objectContaining({
          order_no: "auto_dispatch_digest:2026-07-07",
          kind: "auto_dispatch_digest",
          target: "Umanager"
        })
      ])
    );
  });

  it("skips unknown buildings and reports them to the manager", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061604",
        checkout_date: "2026-07-07",
        building: "Unmapped Hall 57",
        room_type_raw: "Unmapped Hall 57",
        has_bbq: 0,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const summary = await runAutoDispatchJob(env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), todayAtTaipei08);

    expect(summary?.unknownBuilding).toEqual(["OBE53650100026061604"]);
    expect(summary?.managerDigest).toBe("sent");
    expect(db.cleaningDispatches).toHaveLength(0);
    expect(pushTargets(fetchMock)).toEqual(["Umanager"]);
  });

  it("creates only a draft when CLEANING_GROUP_TARGET is not configured", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061605",
        checkout_date: "2026-07-07",
        has_bbq: 0,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const summary = await runAutoDispatchJob(env(db), todayAtTaipei08);

    const dispatches = [...db.cleaningDispatches.values()];
    expect(summary?.groupStatus).toBe("not_configured");
    expect(summary?.draftOnly).toBe(1);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0].status).toBe("draft");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not push when CLEANING_GROUP_TARGET is configured but the group has not joined", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061606",
        checkout_date: "2026-07-07",
        has_bbq: 0,
        has_breakfast: 0
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const summary = await runAutoDispatchJob(env(db, { CLEANING_GROUP_TARGET: "Cmissing" }), todayAtTaipei08);

    expect(summary?.groupStatus).toBe("not_connected");
    expect(summary?.draftOnly).toBe(1);
    expect([...db.cleaningDispatches.values()][0].status).toBe("draft");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function env(db: FakeD1Database, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
    checkout_date: "2026-07-07",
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
  updated_at?: string;
  payload_preview: string | null;
  status?: string;
  error?: string | null;
}

class FakeD1Database {
  readonly bookings = new Map<string, StoredBooking>();
  readonly cleaningDispatches = new Map<string, CleaningDispatchRow>();
  readonly lineGroups = new Map<string, LineGroupRow>();
  readonly notificationLogs: NotificationLogRow[] = [];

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

    if (normalized.startsWith("select group_id from line_groups")) {
      const group = this.db.lineGroups.get(String(this.values[0]));
      return (group && group.left_at === null ? { group_id: group.group_id } : null) as T | null;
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

    if (normalized.startsWith("select * from bookings where checkout_date")) {
      const checkoutDate = String(this.values[0]);
      return d1Result(
        [...this.db.bookings.values()]
          .filter((row) => row.checkout_date === checkoutDate)
          .sort((a, b) => a.order_no.localeCompare(b.order_no)) as T[]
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
