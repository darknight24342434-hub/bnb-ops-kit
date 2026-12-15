import { afterEach, describe, expect, it, vi } from "vitest";
import type { CleaningReport, CleaningSummary, LineGroupRow } from "../src/cleaningReports";
import { app } from "../src/index";
import type { LineWebhookBody } from "../src/line/router";
import { createLineSignature } from "../src/line/verify";

const adminToken = "unit-test-token";
const viewerToken = "unit-test-viewer-token";
const lineSecret = "unit-test-channel-secret";

describe("cleaning reports and line groups", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("captures join events and updates last_event_at on later group messages", async () => {
    const db = new FakeD1Database();

    const joinResponse = await signedWebhook(db, {
      events: [
        {
          type: "join",
          source: {
            type: "group",
            groupId: "Ccleaning"
          },
          timestamp: Date.parse("2026-07-06T01:00:00.000Z")
        }
      ]
    });

    expect(joinResponse.status).toBe(200);
    expect(db.lineGroups.get("Ccleaning")).toMatchObject({
      group_id: "Ccleaning",
      joined_at: "2026-07-06T01:00:00.000Z",
      left_at: null,
      last_event_at: "2026-07-06T01:00:00.000Z"
    });

    const messageResponse = await signedWebhook(db, {
      events: [
        {
          type: "message",
          replyToken: "reply-token",
          source: {
            type: "group",
            groupId: "Ccleaning",
            userId: "Ustaff"
          },
          timestamp: Date.parse("2026-07-06T02:30:00.000Z"),
          message: {
            id: "text-noise",
            type: "text",
            text: "今天好熱"
          }
        }
      ]
    });

    expect(messageResponse.status).toBe(200);
    expect(db.lineGroups.get("Ccleaning")?.last_event_at).toBe("2026-07-06T02:30:00.000Z");
    expect(db.cleaningReports).toHaveLength(0);

    const groupsResponse = await app.request(
      "/admin/line-groups",
      {
        method: "GET",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db)
    );
    const groups = (await groupsResponse.json()) as LineGroupRow[];

    expect(groupsResponse.status).toBe(200);
    expect(groups).toHaveLength(1);
    expect(groups[0].group_id).toBe("Ccleaning");
  });

  it("stores only keyword-matched group text reports and replies to matched reports", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(
      db,
      {
        events: [
          groupTextEvent("3樓完成", "done-1", "2026-07-06T02:00:00.000Z"),
          groupTextEvent("2樓大房損壞", "damage-1", "2026-07-06T02:01:00.000Z"),
          groupTextEvent("有遺留物 手機一支", "lost-1", "2026-07-06T02:02:00.000Z"),
          groupTextEvent("今天好熱", "noise-1", "2026-07-06T02:03:00.000Z")
        ]
      },
      {
        LINE_CHANNEL_ACCESS_TOKEN: "line-token"
      }
    );
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual([
      "cleaning_done",
      "cleaning_damage",
      "cleaning_lost_item",
      "cleaning_group_text_ignored"
    ]);
    expect(db.cleaningReports.map((report) => report.report_type)).toEqual(["done", "damage", "lost_item"]);
    expect(db.cleaningReports.map((report) => report.text)).toEqual([
      "3樓完成",
      "2樓大房損壞",
      "有遺留物 手機一支"
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchPayloads(fetchMock)).toEqual([
      "已記錄：完成",
      "已記錄：損壞",
      "已記錄：遺留物"
    ]);
  });

  it("does not store user-sourced text containing completion keywords as cleaning reports", async () => {
    const db = new FakeD1Database();

    const response = await signedWebhook(db, {
      events: [
        {
          type: "message",
          replyToken: "reply-token",
          source: {
            type: "user",
            userId: "Ucustomer"
          },
          timestamp: Date.parse("2026-07-06T02:00:00.000Z"),
          message: {
            id: "user-text",
            type: "text",
            text: "付款完成，請確認"
          }
        }
      ]
    });

    expect(response.status).toBe(200);
    expect(db.cleaningReports).toHaveLength(0);
  });

  it("stores group image reports as photos without replying", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(
      db,
      {
        events: [
          {
            type: "message",
            replyToken: "reply-token",
            source: {
              type: "group",
              groupId: "Ccleaning",
              userId: "Ustaff"
            },
            timestamp: Date.parse("2026-07-06T02:00:00.000Z"),
            message: {
              id: "image-message-1",
              type: "image",
              contentProvider: {
                type: "line"
              }
            }
          }
        ]
      },
      {
        LINE_CHANNEL_ACCESS_TOKEN: "line-token"
      }
    );

    expect(response.status).toBe(200);
    expect(db.cleaningReports).toHaveLength(1);
    expect(db.cleaningReports[0]).toMatchObject({
      report_type: "photo",
      line_message_id: "image-message-1",
      text: null
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("links reports only when the day has exactly one sent dispatch", async () => {
    const uniqueDb = new FakeD1Database();
    uniqueDb.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-unique", status: "sent" }));
    await signedWebhook(uniqueDb, { events: [groupTextEvent("1樓完成", "unique", "2026-07-06T02:00:00.000Z")] });
    expect(uniqueDb.cleaningReports[0].dispatch_id).toBe("dispatch-unique");

    const emptyDb = new FakeD1Database();
    await signedWebhook(emptyDb, { events: [groupTextEvent("1樓完成", "empty", "2026-07-06T02:00:00.000Z")] });
    expect(emptyDb.cleaningReports[0].dispatch_id).toBeNull();

    const multipleDb = new FakeD1Database();
    multipleDb.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-one", status: "sent" }));
    multipleDb.seedCleaningDispatch(cleaningDispatch({ id: "dispatch-two", building: "二館", status: "sent" }));
    await signedWebhook(multipleDb, { events: [groupTextEvent("1樓完成", "multiple", "2026-07-06T02:00:00.000Z")] });
    expect(multipleDb.cleaningReports[0].dispatch_id).toBeNull();
  });

  it("returns daily cleaning summary JSON and copyable summary_text", async () => {
    const db = new FakeD1Database();
    db.seedCleaningDispatch(
      cleaningDispatch({
        id: "dispatch-summary",
        status: "sent",
        sent_at: "2026-07-06T01:00:00.000Z"
      })
    );
    db.seedCleaningReport(
      cleaningReport({
        id: "report-done",
        report_type: "done",
        text: "3樓完成",
        dispatch_id: "dispatch-summary",
        reported_at: "2026-07-06T02:00:00.000Z"
      })
    );
    db.seedCleaningReport(
      cleaningReport({
        id: "report-damage",
        report_type: "damage",
        text: "2樓大房損壞",
        dispatch_id: "dispatch-summary",
        reported_at: "2026-07-06T02:05:00.000Z"
      })
    );

    const response = await app.request(
      "/admin/cleaning-summary?date=2026-07-06",
      {
        method: "GET",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db)
    );
    const summary = (await response.json()) as CleaningSummary;

    expect(response.status).toBe(200);
    expect(summary.dispatches).toEqual([
      {
        id: "dispatch-summary",
        building: "一館",
        status: "sent",
        message_preview: "7/6\n一館(無烤肉/無早餐)",
        sent_at: "2026-07-06T01:00:00.000Z"
      }
    ]);
    expect(summary.report_groups).toHaveLength(1);
    expect(summary.report_groups[0].reports).toHaveLength(2);
    expect(summary.summary_text).toContain("一館｜派工狀態：sent｜完成 1｜損壞 1｜遺留物 0");
    expect(summary.summary_text).toContain("2樓大房損壞");
    expect((summary as CleaningSummary & { role: string }).role).toBe("admin");

    const viewerResponse = await app.request(
      "/admin/cleaning-summary?date=2026-07-06",
      {
        method: "GET",
        headers: {
          "x-admin-token": viewerToken
        }
      },
      env(db, { VIEWER_API_TOKEN: viewerToken })
    );
    const viewerSummary = (await viewerResponse.json()) as CleaningSummary & { role: string };

    expect(viewerResponse.status).toBe(200);
    expect(viewerSummary.role).toBe("viewer");
    expect(viewerSummary.summary_text).toContain("退房檢查總表");

    const emptyResponse = await app.request(
      "/admin/cleaning-summary?date=2026-07-07",
      {
        method: "GET",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db)
    );
    const emptySummary = (await emptyResponse.json()) as CleaningSummary;

    expect(emptyResponse.status).toBe(200);
    expect(emptySummary.dispatches).toEqual([]);
    expect(emptySummary.report_groups).toEqual([]);
    expect(emptySummary.summary_text).toContain("本日無派工與回報");

    const unauthorizedResponse = await app.request(
      "/admin/cleaning-summary?date=2026-07-06",
      {
        method: "GET"
      },
      env(db)
    );
    expect(unauthorizedResponse.status).toBe(401);
  });
});

async function signedWebhook(
  db: FakeD1Database,
  body: LineWebhookBody,
  overrides: Partial<Record<string, unknown>> = {}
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
    env(db, {
      LINE_CHANNEL_SECRET: lineSecret,
      ...overrides
    })
  );
}

function env(db: FakeD1Database, overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    ADMIN_API_TOKEN: adminToken,
    LINE_CHANNEL_SECRET: lineSecret,
    DB: db as unknown as D1Database,
    ...overrides
  };
}

function groupTextEvent(text: string, id: string, iso: string): NonNullable<LineWebhookBody["events"]>[number] {
  return {
    type: "message",
    replyToken: `reply-${id}`,
    source: {
      type: "group",
      groupId: "Ccleaning",
      userId: "Ustaff"
    },
    timestamp: Date.parse(iso),
    message: {
      id,
      type: "text",
      text
    }
  };
}

function cleaningDispatch(overrides: Partial<CleaningDispatchRow> = {}): CleaningDispatchRow {
  return {
    id: "dispatch-1",
    order_no: "OBE123",
    building: "一館",
    dispatch_date: "2026-07-06",
    has_bbq: 0,
    has_breakfast: 0,
    message_text: "7/6\n一館(無烤肉/無早餐)\n1樓含外圍-600",
    status: "draft",
    created_at: "2026-07-06T00:30:00.000Z",
    sent_at: null,
    ...overrides
  };
}

function cleaningReport(overrides: Partial<CleaningReport> = {}): CleaningReport {
  return {
    id: "report-1",
    group_id: "Ccleaning",
    line_user_id: "Ustaff",
    report_type: "done",
    text: "3樓完成",
    line_message_id: null,
    dispatch_id: null,
    reported_at: "2026-07-06T02:00:00.000Z",
    ...overrides
  };
}

function fetchPayloads(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map((call) => {
    const init = call[1] as RequestInit;
    const payload = JSON.parse(String(init.body)) as { messages: Array<{ text: string }> };
    return payload.messages[0].text;
  });
}

class FakeD1Database {
  readonly lineGroups = new Map<string, LineGroupRow>();
  readonly cleaningReports: CleaningReport[] = [];
  readonly cleaningDispatches = new Map<string, CleaningDispatchRow>();

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedLineGroup(row: LineGroupRow): void {
    this.lineGroups.set(row.group_id, clone(row));
  }

  seedCleaningReport(row: CleaningReport): void {
    this.cleaningReports.push(clone(row));
  }

  seedCleaningDispatch(row: CleaningDispatchRow): void {
    this.cleaningDispatches.set(row.id, clone(row));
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

    if (normalized.startsWith("insert into line_groups")) {
      this.runLineGroupUpsert(normalized);
      return d1Result();
    }

    if (normalized.startsWith("insert into cleaning_reports")) {
      const [id, groupId, lineUserId, reportType, text, lineMessageId, dispatchId, reportedAt] = this.values as [
        string,
        string,
        string | null,
        CleaningReport["report_type"],
        string | null,
        string | null,
        string | null,
        string
      ];
      this.db.seedCleaningReport({
        id,
        group_id: groupId,
        line_user_id: lineUserId,
        report_type: reportType,
        text,
        line_message_id: lineMessageId,
        dispatch_id: dispatchId,
        reported_at: reportedAt
      });
      return d1Result();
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
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from line_groups")) {
      const rows = [...this.db.lineGroups.values()].sort((a, b) =>
        (b.last_event_at ?? b.joined_at ?? b.left_at ?? b.group_id).localeCompare(
          a.last_event_at ?? a.joined_at ?? a.left_at ?? a.group_id
        )
      );
      return d1Result(rows as T[]);
    }

    if (normalized.startsWith("select id from cleaning_dispatches")) {
      const dispatchDate = String(this.values[0]);
      const rows = [...this.db.cleaningDispatches.values()]
        .filter((dispatch) => dispatch.status === "sent" && dispatch.dispatch_date === dispatchDate)
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((dispatch) => ({ id: dispatch.id }));
      return d1Result(rows as T[]);
    }

    if (normalized.startsWith("select * from cleaning_dispatches where dispatch_date")) {
      const dispatchDate = String(this.values[0]);
      const rows = [...this.db.cleaningDispatches.values()]
        .filter((dispatch) => dispatch.dispatch_date === dispatchDate)
        .sort((a, b) => a.building.localeCompare(b.building) || a.created_at.localeCompare(b.created_at));
      return d1Result(rows as T[]);
    }

    if (normalized.startsWith("select * from cleaning_reports where reported_at")) {
      const [startIso, endIso] = this.values as [string, string];
      const rows = this.db.cleaningReports
        .filter((report) => report.reported_at >= startIso && report.reported_at < endIso)
        .sort((a, b) => a.group_id.localeCompare(b.group_id) || a.reported_at.localeCompare(b.reported_at));
      return d1Result(rows as T[]);
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }

  private runLineGroupUpsert(normalized: string): void {
    if (normalized.includes("joined_at = coalesce")) {
      const [groupId, joinedAt, latestActivityAt] = this.values as [string, string, string];
      const existing = this.db.lineGroups.get(groupId);
      this.db.seedLineGroup({
        group_id: groupId,
        joined_at: existing?.joined_at ?? joinedAt,
        left_at: null,
        last_event_at: latestActivityAt
      });
      return;
    }

    if (normalized.includes("left_at = excluded.left_at")) {
      const [groupId, leftAt, latestActivityAt] = this.values as [string, string, string];
      const existing = this.db.lineGroups.get(groupId);
      this.db.seedLineGroup({
        group_id: groupId,
        joined_at: existing?.joined_at ?? null,
        left_at: leftAt,
        last_event_at: latestActivityAt
      });
      return;
    }

    const [groupId, latestActivityAt] = this.values as [string, string];
    const existing = this.db.lineGroups.get(groupId);
    this.db.seedLineGroup({
      group_id: groupId,
      joined_at: existing?.joined_at ?? null,
      left_at: existing?.left_at ?? null,
      last_event_at: latestActivityAt
    });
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
  return JSON.parse(JSON.stringify(value));
}
