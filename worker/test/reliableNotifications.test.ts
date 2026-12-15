import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sendReliableNotificationPush } from "../src/notifications";
import { textMessage } from "../src/line/client";

const adminToken = "unit-test-token";
const lineToken = "line-token";

describe("reliable notification delivery log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("records successful pushes as sent", async () => {
    const db = new FakeD1Database();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db), {
      orderNo: "success:1",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("ok")],
      sentAt: "2026-07-28T00:00:00.000Z",
      payloadPreview: "ok"
    });

    expect(result).toMatchObject({ status: "sent", pushStatus: 200, attempts: 1, error: null });
    expect(db.notificationLogs[0]).toMatchObject({ status: "sent", error: null });
    expect(db.notificationLogs[0].updated_at).not.toBe(db.notificationLogs[0].sent_at);
  });

  it("claims concurrent reliable pushes so only one LINE push is sent", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => {
      await Promise.resolve();
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const results = await Promise.all([
      sendReliableNotificationPush(db as unknown as D1Database, env(db), {
        orderNo: "race:1",
        kind: "payment_reminder",
        target: "Uguest",
        messages: [textMessage("only once")],
        sentAt: "2026-07-28T00:00:00.000Z",
        payloadPreview: "only once"
      }),
      sendReliableNotificationPush(db as unknown as D1Database, env(db), {
        orderNo: "race:1",
        kind: "payment_reminder",
        target: "Uguest",
        messages: [textMessage("only once")],
        sentAt: "2026-07-28T00:00:00.000Z",
        payloadPreview: "only once"
      })
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(["sent", "skipped"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.notificationLogs).toHaveLength(1);
    expect(db.notificationLogs[0]).toMatchObject({ status: "sent", error: null });
  });

  it("fails closed when claim changes are unknown and does not send", async () => {
    const db = new FakeD1Database();
    db.claimChangesUnknown = true;
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db), {
      orderNo: "unknown:claim",
      kind: "payment_reminder",
      target: "Uguest",
      messages: [textMessage("must not send")],
      sentAt: "2026-07-28T00:00:00.000Z",
      payloadPreview: "must not send",
      enforceReplyAuthority: true
    });

    expect(result).toMatchObject({ status: "skipped", pushStatus: null, attempts: 0, error: "notification_claim_changes_unknown" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.notificationLogs).toHaveLength(1);
    expect(db.notificationLogs[0]).toMatchObject({ status: "retrying", error: "notification_send_claimed" });
  });

  it("records non-retryable failures as failed with the LINE status code", async () => {
    const db = new FakeD1Database();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 400 })));

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db), {
      orderNo: "failed:400",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("bad")],
      sentAt: "2026-07-28T00:01:00.000Z",
      payloadPreview: "bad"
    });

    expect(result).toMatchObject({ status: "failed", pushStatus: 400, attempts: 1, error: "line_push_400" });
    expect(db.notificationLogs[0]).toMatchObject({ status: "failed", error: "line_push_400" });
  });

  it("retries 429 and records the eventual success", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db), {
      orderNo: "retry:429",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("retry")],
      sentAt: "2026-07-28T00:02:00.000Z",
      payloadPreview: "retry"
    });

    expect(result).toMatchObject({ status: "sent", pushStatus: 200, attempts: 2, error: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(db.notificationLogs[0]).toMatchObject({ status: "sent", error: null });
  });

  it("marks retry exhaustion as failed", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db), {
      orderNo: "retry:exhausted",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("down")],
      sentAt: "2026-07-28T00:03:00.000Z",
      payloadPreview: "down"
    });

    expect(result).toMatchObject({ status: "failed", pushStatus: 503, attempts: 4, error: "line_push_503" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(db.notificationLogs[0]).toMatchObject({ status: "failed", error: "line_push_503" });
  });

  it("reports failure counts and latest error from the admin read-only endpoint", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog(log({ id: "old", sent_at: "2026-07-27T22:58:00.000Z", status: "failed", error: "line_push_500" }));
    db.seedNotificationLog(log({ id: "recent-1", sent_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(), status: "failed", error: "line_push_429" }));
    db.seedNotificationLog(log({ id: "recent-2", sent_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(), status: "failed", error: "line_push_503" }));

    const response = await app.request(
      "/admin/notification-failures",
      { method: "GET", headers: { "x-admin-token": adminToken } },
      env(db)
    );
    const json = (await response.json()) as { failed_count: number; latest_error: string | null };

    expect(response.status).toBe(200);
    expect(json.failed_count).toBe(2);
    expect(json.latest_error).toBe("line_push_503");
  });

  it("uses updated_at and id as the latest-error tie-break for upserted failed rows", async () => {
    const db = new FakeD1Database();
    const sameSentAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    db.seedNotificationLog(
      log({
        id: "failed-b",
        sent_at: sameSentAt,
        updated_at: "2026-07-28T00:10:00.000Z",
        status: "failed",
        error: "line_push_400"
      })
    );
    db.seedNotificationLog(
      log({
        id: "failed-a",
        sent_at: sameSentAt,
        updated_at: "2026-07-28T00:20:00.000Z",
        status: "failed",
        error: "line_push_503"
      })
    );

    const response = await app.request(
      "/admin/notification-failures",
      { method: "GET", headers: { "x-admin-token": adminToken } },
      env(db)
    );
    const json = (await response.json()) as { latest_error: string | null };

    expect(response.status).toBe(200);
    expect(json.latest_error).toBe("line_push_503");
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
  readonly notificationLogs: NotificationLogRow[] = [];
  claimChangesUnknown = false;

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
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
    if (normalized.startsWith("insert or ignore into notification_log")) {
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
      const exists = this.db.notificationLogs.some((item) => item.order_no === orderNo && item.kind === kind && item.target === target);
      if (!exists) {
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
      }
      return this.db.claimChangesUnknown ? d1ResultUnknown() : d1Result([], exists ? 0 : 1);
    }
    if (normalized.startsWith("insert into notification_log")) {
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
      return d1Result();
    }
    if (normalized.includes("set sent_at = ?, updated_at = ?, payload_preview = ?, status = 'retrying'")) {
      const [sentAt, updatedAt, payloadPreview, error, id] = this.values as [string, string, string, string | null, string];
      const row = this.db.notificationLogs.find(
        (item) => item.id === id && item.status !== "sent" && !(item.status === "retrying" && item.error === "notification_send_claimed")
      );
      if (row) {
        row.sent_at = sentAt;
        row.updated_at = updatedAt;
        row.payload_preview = payloadPreview;
        row.status = "retrying";
        row.error = error;
      }
      return this.db.claimChangesUnknown ? d1ResultUnknown() : d1Result([], row ? 1 : 0);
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
    if (normalized.startsWith("select id, status from notification_log")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row = this.db.notificationLogs.find((item) => item.order_no === orderNo && item.kind === kind && item.target === target);
      return (row ? { id: row.id, status: row.status } : null) as T | null;
    }
    if (normalized.startsWith("select count(*) as failed_count")) {
      const [sinceIso] = this.values as [string];
      const rows = this.db.notificationLogs.filter((item) => item.status === "failed" && item.sent_at >= sinceIso);
      const latest = rows.map((item) => item.sent_at).sort().at(-1) ?? null;
      return { failed_count: rows.length, latest_failed_at: latest } as T;
    }
    if (normalized.startsWith("select error from notification_log")) {
      const [sentAt] = this.values as [string];
      const row = this.db.notificationLogs
        .filter((item) => item.status === "failed" && item.sent_at === sentAt)
        .sort(
          normalized.includes("order by updated_at desc, id desc")
            ? compareNotificationRecencyDesc
            : compareSentAtThenIdDesc
        )[0];
      return (row ? { error: row.error } : null) as T | null;
    }
    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("select status from notification_log")) {
      return d1Result(
        this.db.notificationLogs
          .filter((item) => item.kind !== "notification_failure_digest" && (item.status === "sent" || item.status === "failed"))
          .sort(compareNotificationRecencyDesc)
          .slice(0, 100)
          .map((item) => ({ status: item.status, sent_at: item.sent_at, error: item.error })) as T[]
      );
    }
    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function env(db: FakeD1Database): Record<string, unknown> {
  return {
    ADMIN_API_TOKEN: adminToken,
    LINE_CHANNEL_ACCESS_TOKEN: lineToken,
    MANAGER_NOTIFY_TARGET: "Umanager",
    NOTIFICATION_RETRY_DELAYS_MS: "0,0,0",
    DB: db as unknown as D1Database
  };
}

function log(overrides: Partial<NotificationLogRow>): NotificationLogRow {
  return {
    id: "log",
    order_no: "order",
    kind: "manager_manual",
    target: "Umanager",
    sent_at: "2026-07-28T00:00:00.000Z",
    updated_at: overrides.updated_at ?? overrides.sent_at ?? "2026-07-28T00:00:00.000Z",
    payload_preview: null,
    status: "sent",
    error: null,
    ...overrides
  };
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function compareNotificationRecencyDesc(a: NotificationLogRow, b: NotificationLogRow): number {
  return (
    b.updated_at.localeCompare(a.updated_at) ||
    b.sent_at.localeCompare(a.sent_at) ||
    b.order_no.localeCompare(a.order_no) ||
    b.kind.localeCompare(a.kind) ||
    b.target.localeCompare(a.target)
  );
}

function compareSentAtThenIdDesc(a: NotificationLogRow, b: NotificationLogRow): number {
  return b.sent_at.localeCompare(a.sent_at) || b.id.localeCompare(a.id);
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

function d1ResultUnknown<T = unknown>(): D1Result<T> {
  return {
    success: true,
    results: [],
    meta: ({
      served_by: "fake",
      duration: 0,
      last_row_id: 0,
      changed_db: true,
      size_after: 0,
      rows_read: 0,
      rows_written: 0
    } as unknown) as D1Meta & Record<string, unknown>
  };
}

function clone<T>(value: T): T {
  return value === null ? value : JSON.parse(JSON.stringify(value));
}
