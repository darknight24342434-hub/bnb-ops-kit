import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { app } from "../src/index";
import { notifyOwnerSubmission } from "../src/ownerSubmissions";

const adminToken = "unit-test-token";
const lineToken = "line-token";

describe("owner submissions", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("responds to CORS preflight", async () => {
    const response = await app.request("/owner/submit", { method: "OPTIONS" }, env(new FakeD1Database()));

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(response.headers.get("access-control-allow-headers")).toBe("Content-Type");
    expect(response.headers.get("access-control-max-age")).toBe("86400");
  });

  it("rejects non-json requests", async () => {
    const response = await app.request(
      "/owner/submit",
      {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello"
      },
      env(new FakeD1Database())
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_json" });
  });

  it("rejects empty payloads", async () => {
    const response = await postOwner(new FakeD1Database(), {
      odd_account: "  ",
      hall_names: "",
      parking: ""
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "empty" });
  });

  it("rejects payloads larger than 8192 bytes", async () => {
    const response = await app.request(
      "/owner/submit",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ other: "x".repeat(8200) })
      },
      env(new FakeD1Database())
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "too_large" });
  });

  it("inserts, pushes to manager, logs once, and suppresses duplicate notification for the same id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-07T12:00:00.000Z"));
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await postOwner(
      db,
      {
        hall_names: "範例民宿本館 / 範例四館",
        parking: "停車圖已整理",
        faq_edits: "請把寵物規則補清楚"
      },
      { MANAGER_NOTIFY_TARGET: "Umanager" }
    );
    const json = (await response.json()) as { ok: true; id: number };
    const secondNotify = await notifyOwnerSubmission(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      id: json.id,
      summary: "館名: 範例民宿本館 / 範例四館",
      sentAt: "2026-07-07T12:00:01.000Z"
    });

    expect(response.status).toBe(200);
    expect(json).toEqual({ ok: true, id: 1 });
    expect(db.ownerSubmissions).toHaveLength(1);
    expect(db.ownerSubmissions[0]).toMatchObject({
      id: 1,
      submitted_at: "2026-07-07T12:00:00.000Z",
      source_ip: "203.0.113.8",
      status: "new",
      notified_at: "2026-07-07T12:00:00.000Z"
    });
    expect(db.ownerSubmissions[0].summary).toBe("館名: 範例民宿本館 / 範例四館｜停車: 停車圖已整理｜小幫手回答: 請把寵物規則補清楚");
    expect(db.notificationLogs).toHaveLength(1);
    expect(db.notificationLogs[0]).toMatchObject({
      order_no: "owner_submission:1",
      kind: "owner_submission",
      target: "Umanager"
    });
    expect(pushTargets(fetchMock)).toEqual(["Umanager"]);
    expect(pushTexts(fetchMock)[0]).toContain("📩 業主回覆了（進度頁）");
    expect(pushTexts(fetchMock)[0]).toContain("查看全部：用 /admin/owner-submissions");
    expect(secondNotify).toBe("already_sent");
    expect(pushTexts(fetchMock)).toHaveLength(1);
  });

  it("stores without push when manager target is not configured", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await postOwner(db, { other: "我晚點補資料" });

    expect(response.status).toBe(200);
    expect(db.ownerSubmissions).toHaveLength(1);
    expect(db.ownerSubmissions[0].notified_at).toBeNull();
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({
        kind: "owner_submission",
        target: "MANAGER_NOTIFY_TARGET_not_configured",
        status: "skipped",
        error: "MANAGER_NOTIFY_TARGET_not_configured"
      })
    ]);
    expect(pushTexts(fetchMock)).toHaveLength(0);
  });

  it("rate limits the same source ip by D1 count over the last hour", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-07T12:00:00.000Z"));
    const db = new FakeD1Database();
    for (let index = 0; index < 10; index += 1) {
      db.seedOwnerSubmission({
        id: index + 1,
        submitted_at: `2026-07-07T11:${String(index).padStart(2, "0")}:00.000Z`,
        source_ip: "203.0.113.8",
        payload: "{}",
        summary: "seed",
        status: "new",
        notified_at: null
      });
    }

    const response = await postOwner(db, { other: "第十一筆" });

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: "rate_limited" });
    expect(db.ownerSubmissions).toHaveLength(10);
  });

  it("protects and lists admin owner submissions", async () => {
    const db = new FakeD1Database();
    db.seedOwnerSubmission(ownerSubmission({ id: 1, summary: "停車: A", status: "new" }));
    db.seedOwnerSubmission(ownerSubmission({ id: 2, summary: "其他: done", status: "closed" }));

    const unauthorized = await app.request("/admin/owner-submissions", { method: "GET" }, env(db));
    const listedNew = await app.request(
      "/admin/owner-submissions",
      {
        method: "GET",
        headers: { "x-admin-token": adminToken }
      },
      env(db)
    );
    const listedAll = await app.request(
      "/admin/owner-submissions?status=all",
      {
        method: "GET",
        headers: { "x-admin-token": adminToken }
      },
      env(db)
    );

    expect(unauthorized.status).toBe(401);
    expect(listedNew.status).toBe(200);
    await expect(listedNew.json()).resolves.toEqual([
      {
        id: 1,
        submitted_at: "2026-07-07T10:00:00.000Z",
        summary: "停車: A",
        status: "new"
      }
    ]);
    await expect(listedAll.json()).resolves.toHaveLength(2);
  });
});

async function postOwner(
  db: FakeD1Database,
  body: Record<string, unknown>,
  overrides: Partial<Env> = {}
): Promise<Response> {
  return await app.request(
    "/owner/submit",
    {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cf-connecting-ip": "203.0.113.8"
      },
      body: JSON.stringify(body)
    },
    env(db, overrides)
  );
}

function env(db: FakeD1Database, overrides: Partial<Env> = {}): Env {
  return {
    ADMIN_API_TOKEN: adminToken,
    LINE_CHANNEL_ACCESS_TOKEN: lineToken,
    DB: db as unknown as D1Database,
    ...overrides
  };
}

interface OwnerSubmissionRow {
  id: number;
  submitted_at: string;
  source_ip: string | null;
  payload: string;
  summary: string | null;
  status: string;
  notified_at: string | null;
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
  readonly ownerSubmissions: OwnerSubmissionRow[] = [];
  readonly notificationLogs: NotificationLogRow[] = [];
  private nextOwnerSubmissionId = 1;

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  insertOwnerSubmission(row: Omit<OwnerSubmissionRow, "id">): number {
    const id = this.nextOwnerSubmissionId;
    this.nextOwnerSubmissionId += 1;
    this.ownerSubmissions.push({ id, ...clone(row) });
    return id;
  }

  seedOwnerSubmission(row: OwnerSubmissionRow): void {
    this.ownerSubmissions.push(clone(row));
    this.nextOwnerSubmissionId = Math.max(this.nextOwnerSubmissionId, row.id + 1);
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

    if (normalized.startsWith("insert into owner_submissions")) {
      const [submittedAt, sourceIp, payload, summary] = this.values as [string, string | null, string, string];
      const id = this.db.insertOwnerSubmission({
        submitted_at: submittedAt,
        source_ip: sourceIp,
        payload,
        summary,
        status: "new",
        notified_at: null
      });
      return d1Result([], id);
    }

    if (normalized.startsWith("update owner_submissions set notified_at")) {
      const [notifiedAt, id] = this.values as [string, number];
      const row = this.db.ownerSubmissions.find((submission) => submission.id === Number(id));
      if (row) {
        row.notified_at = notifiedAt;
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
        return d1Result([], 0, 0);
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

    if (normalized.startsWith("select count(*) as count from owner_submissions")) {
      const [sourceIp, since] = this.values as [string, string];
      const count = this.db.ownerSubmissions.filter(
        (row) => row.source_ip === sourceIp && row.submitted_at >= since
      ).length;
      return { count } as T;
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

    if (normalized.startsWith("select id, submitted_at, summary, status from owner_submissions where status")) {
      const [status] = this.values as [string];
      return d1Result(this.db.ownerSubmissions.filter((row) => row.status === status).map(toListItem).sort(sortList) as T[]);
    }

    if (normalized.startsWith("select id, submitted_at, summary, status from owner_submissions order by")) {
      return d1Result(this.db.ownerSubmissions.map(toListItem).sort(sortList) as T[]);
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function ownerSubmission(overrides: Partial<OwnerSubmissionRow> = {}): OwnerSubmissionRow {
  return {
    id: 1,
    submitted_at: "2026-07-07T10:00:00.000Z",
    source_ip: "203.0.113.8",
    payload: "{}",
    summary: "seed",
    status: "new",
    notified_at: null,
    ...overrides
  };
}

function toListItem(row: OwnerSubmissionRow): Pick<OwnerSubmissionRow, "id" | "submitted_at" | "summary" | "status"> {
  return {
    id: row.id,
    submitted_at: row.submitted_at,
    summary: row.summary,
    status: row.status
  };
}

function sortList(
  left: Pick<OwnerSubmissionRow, "id" | "submitted_at">,
  right: Pick<OwnerSubmissionRow, "id" | "submitted_at">
): number {
  return right.submitted_at.localeCompare(left.submitted_at) || right.id - left.id;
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

function d1Result<T = unknown>(results: T[] = [], lastRowId = 0, changes = 1): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      served_by: "fake",
      duration: 0,
      changes,
      last_row_id: lastRowId,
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
