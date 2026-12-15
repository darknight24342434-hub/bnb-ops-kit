import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildConsoleSummary } from "../src/consoleSummary";
import { listDraftInquiries, type DraftInquiryRow } from "../src/draftInquiries";
import { app } from "../src/index";
import { isInternalLineUser, removeInternalLineIdentity, upsertInternalLineIdentity } from "../src/internalIdentities";
import { routeLineWebhook, type LineHandlerSet, type LineWebhookBody } from "../src/line/router";

const adminToken = "unit-test-admin-token";
const defaultInternalUser = "U00000000000000000000000000000001";
const normalUser = "Ucustomer-normal";
const dynamicInternalUser = "Uowner-new";

const handlers: LineHandlerSet = {
  onText: vi.fn(async () => ({ handled: true as const, kind: "text" })),
  onImage: vi.fn(async () => ({ handled: true as const, kind: "image" })),
  onPostback: vi.fn(async () => ({ handled: true as const, kind: "postback" }))
};

describe("internal LINE identity exclusion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("① ignores an internal user text containing booking intent without creating a draft inquiry", async () => {
    const db = new FakeD1Database();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    const result = await routeLineWebhook(
      textWebhook(defaultInternalUser, "我要訂房"),
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }) as never,
      handlers
    );

    expect(result.handled).toEqual(["internal_identity_ignored"]);
    expect(db.draftInquiries).toHaveLength(0);
    expect(handlers.onText).not.toHaveBeenCalled();
  });

  it("② keeps the same booking-intent text working for a normal guest", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await routeLineWebhook(
      textWebhook(normalUser, "我要訂房"),
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }) as never,
      handlers
    );

    expect(result.handled).toEqual(["draft_inquiry_created", "text"]);
    expect(db.draftInquiries).toHaveLength(1);
    expect(db.draftInquiries[0]).toMatchObject({
      line_user_id: normalUser,
      matched_keyword: "訂房",
      status: "pending"
    });
    expect(handlers.onText).toHaveBeenCalledTimes(1);
  });

  it("③ excludes internal identities from pending inquiry and skipped backlog statistics", async () => {
    const db = new FakeD1Database();
    db.seedDraftInquiry(draft("internal-draft", defaultInternalUser));
    db.seedDraftInquiry(draft("guest-draft", normalUser));
    db.seedInbox({ target: defaultInternalUser, status: "paused_skip", received_at: "2026-07-28T00:00:00.000Z" });
    db.seedInbox({ target: normalUser, status: "paused_skip", received_at: "2026-07-28T00:10:00.000Z" });

    const summary = await buildConsoleSummary(db as unknown as D1Database, new Date("2026-07-28T01:00:00.000Z"));

    expect(summary.pending_inquiries.map((row) => row.id)).toEqual(["guest-draft"]);
    expect(summary.skipped_backlog).toMatchObject({
      total: 1,
      distinct_senders: 1,
      last_24h: 1,
      latest_at: "2026-07-28T00:10:00.000Z"
    });
  });

  it("shows an allowlisted internal identity in the console pending panel and skipped backlog", async () => {
    const db = new FakeD1Database();
    db.settings.set("there_reply_allowlist", defaultInternalUser);
    db.seedDraftInquiry(draft("allowlisted-console-draft", defaultInternalUser));
    db.seedInbox({ target: defaultInternalUser, status: "paused_skip", received_at: "2026-07-28T00:10:00.000Z" });

    const summary = await buildConsoleSummary(db as unknown as D1Database, new Date("2026-07-28T01:00:00.000Z"));

    expect(summary.pending_inquiries.map((row) => row.id)).toEqual(["allowlisted-console-draft"]);
    expect(summary.skipped_backlog).toMatchObject({
      total: 1,
      distinct_senders: 1,
      last_24h: 1,
      latest_at: "2026-07-28T00:10:00.000Z"
    });
  });

  it("keeps an internal identity out of the console panel when the allowlist is empty", async () => {
    const db = new FakeD1Database();
    db.settings.set("there_reply_allowlist", "");
    db.seedDraftInquiry(draft("internal-console-draft", defaultInternalUser));
    db.seedInbox({ target: defaultInternalUser, status: "paused_skip", received_at: "2026-07-28T00:10:00.000Z" });

    const summary = await buildConsoleSummary(db as unknown as D1Database, new Date("2026-07-28T01:00:00.000Z"));

    expect(summary.pending_inquiries).toEqual([]);
    expect(summary.skipped_backlog).toMatchObject({ total: 0, distinct_senders: 0, last_24h: 0, latest_at: null });
  });

  it("returns an allowlisted internal identity from the draft inquiry list", async () => {
    const db = new FakeD1Database();
    db.settings.set("there_reply_allowlist", defaultInternalUser);
    db.seedDraftInquiry(draft("allowlisted-list-draft", defaultInternalUser));

    const rows = await listDraftInquiries(db as unknown as D1Database, "pending");

    expect(rows.map((row) => row.id)).toEqual(["allowlisted-list-draft"]);
  });

  it("keeps an internal identity out of the draft inquiry list when the allowlist is empty", async () => {
    const db = new FakeD1Database();
    db.settings.set("there_reply_allowlist", "");
    db.seedDraftInquiry(draft("internal-list-draft", defaultInternalUser));

    const rows = await listDraftInquiries(db as unknown as D1Database, "pending");

    expect(rows).toEqual([]);
  });

  it("④ admin endpoint adds an internal identity and the exclusion is effective immediately", async () => {
    const db = new FakeD1Database();
    await adminPost(db, "/admin/internal-line-ids", { line_user_id: dynamicInternalUser, label: "owner", verified_by: "unit" });

    const result = await routeLineWebhook(
      textWebhook(dynamicInternalUser, "我要訂房"),
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }) as never,
      handlers
    );
    const listed = await adminGet(db, "/admin/internal-line-ids");
    const listedJson = (await listed.json()) as { identities: Array<{ line_user_id: string; label: string; verified_by: string; protected: boolean }> };

    expect(result.handled).toEqual(["internal_identity_ignored"]);
    expect(db.draftInquiries).toHaveLength(0);
    expect(listedJson.identities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ line_user_id: dynamicInternalUser, label: "owner", verified_by: "unit", protected: true })
      ])
    );
  });

  it("⑤ removing an internal identity restores normal guest treatment", async () => {
    const db = new FakeD1Database();
    await adminPost(db, "/admin/internal-line-ids", { line_user_id: dynamicInternalUser, label: "internal", verified_by: "unit" });
    const removed = await app.request(
      `/admin/internal-line-ids/${encodeURIComponent(dynamicInternalUser)}`,
      {
        method: "DELETE",
        headers: { "x-admin-token": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ confirm_line_user_id: dynamicInternalUser })
      },
      env(db)
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await routeLineWebhook(
      textWebhook(dynamicInternalUser, "我要訂房"),
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }) as never,
      handlers
    );

    expect(removed.status).toBe(200);
    expect(result.handled).toEqual(["draft_inquiry_created", "text"]);
    expect(db.draftInquiries).toHaveLength(1);
    expect(db.draftInquiries[0].line_user_id).toBe(dynamicInternalUser);
  });

  it("requires delete confirmation, returns 404 for missing IDs, and protects owner identities", async () => {
    const db = new FakeD1Database();
    await adminPost(db, "/admin/internal-line-ids", { line_user_id: dynamicInternalUser, label: "owner", verified_by: "unit" });

    const missingConfirm = await app.request(
      `/admin/internal-line-ids/${encodeURIComponent(dynamicInternalUser)}`,
      { method: "DELETE", headers: { "x-admin-token": adminToken, "content-type": "application/json" }, body: "{}" },
      env(db)
    );
    const protectedDelete = await app.request(
      `/admin/internal-line-ids/${encodeURIComponent(dynamicInternalUser)}`,
      {
        method: "DELETE",
        headers: { "x-admin-token": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ confirm_line_user_id: dynamicInternalUser })
      },
      env(db)
    );
    const missing = await app.request(
      "/admin/internal-line-ids/Umissing",
      {
        method: "DELETE",
        headers: { "x-admin-token": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ confirm_line_user_id: "Umissing" })
      },
      env(db)
    );

    expect(missingConfirm.status).toBe(400);
    await expect(missingConfirm.json()).resolves.toMatchObject({ error: "delete_confirmation_required" });
    expect(protectedDelete.status).toBe(409);
    await expect(protectedDelete.json()).resolves.toMatchObject({ error: "protected_identity_requires_override" });
    expect(missing.status).toBe(404);
  });

  // 這兩個測試存在的理由，是阻止 src/internalIdentities.ts 裡的
  // listInternalLineIdentities 與 loadInternalLineIdentitiesForMutation 這兩支載入器被合併。
  // 它們刻意斷言的是「那句 INSERT INTO app_settings 根本沒有被執行」，
  // 而不是「有拋出例外」，因為「先寫回去再拋例外」會通過後者而清單已經被覆蓋掉。
  // 要刪除或修改這兩個測試之前，先讀 src/internalIdentities.ts 中
  // loadInternalLineIdentitiesForMutation 上方的註解。
  it("⑥ upsert stops without writing app_settings when internal identity load throws", async () => {
    const db = new FakeD1Database();
    db.failInternalIdentitySelect = true;

    const error = await captureError(() =>
      upsertInternalLineIdentity(db as unknown as D1Database, { lineUserId: dynamicInternalUser, label: "owner", verifiedBy: "unit" })
    );

    expect(hasAppSettingsWrite(db)).toBe(false);
    expect(error?.message).toMatch(/沒有寫入 app_settings/);
  });

  // 同上：這支與前一支共同保護 mutation 載入器不得和列表載入器合併。
  it("⑦ remove stops without writing app_settings when internal identity load throws", async () => {
    const db = new FakeD1Database();
    db.failInternalIdentitySelect = true;

    const error = await captureError(() =>
      removeInternalLineIdentity(
        db as unknown as D1Database,
        defaultInternalUser,
        { confirmLineUserId: defaultInternalUser, allowProtected: true },
        new Date("2026-07-29T00:00:00.000Z")
      )
    );

    expect(hasAppSettingsWrite(db)).toBe(false);
    expect(error?.message).toMatch(/沒有寫入 app_settings/);
  });

  it("⑧ still creates internal identities from defaults when the app_settings row is missing", async () => {
    const db = new FakeD1Database();

    const identities = await upsertInternalLineIdentity(
      db as unknown as D1Database,
      { lineUserId: dynamicInternalUser, label: "owner", verifiedBy: "unit" },
      new Date("2026-07-29T00:00:00.000Z")
    );

    expect(identities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ line_user_id: defaultInternalUser, label: "test", protected: true }),
        expect.objectContaining({ line_user_id: dynamicInternalUser, label: "owner", verified_by: "unit", protected: true })
      ])
    );
    expect(hasAppSettingsWrite(db)).toBe(true);
  });

  it("⑨ keeps read-only internal identity checks on the existing fallback behavior", async () => {
    const db = new FakeD1Database();
    db.failInternalIdentitySelect = true;

    await expect(isInternalLineUser(db as unknown as D1Database, defaultInternalUser)).resolves.toBe(true);

    expect(hasAppSettingsWrite(db)).toBe(false);
  });
});

async function adminGet(db: FakeD1Database, path: string): Promise<Response> {
  return app.request(path, { method: "GET", headers: { "x-admin-token": adminToken } }, env(db));
}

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
    env(db)
  );
}

function env(db: FakeD1Database, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ADMIN_API_TOKEN: adminToken,
    LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    DB: db as unknown as D1Database,
    ...overrides
  };
}

function textWebhook(userId: string, text: string): LineWebhookBody {
  return {
    events: [
      {
        type: "message",
        replyToken: "reply-token",
        source: {
          type: "user",
          userId
        },
        timestamp: Date.parse("2026-07-28T00:00:00.000Z"),
        message: {
          id: `msg-${userId}`,
          type: "text",
          text
        }
      }
    ]
  };
}

function draft(id: string, lineUserId: string): DraftInquiryRow {
  return {
    id,
    line_user_id: lineUserId,
    text: "我要訂房",
    matched_keyword: "訂房",
    created_at: id === "guest-draft" ? "2026-07-28T00:01:00.000Z" : "2026-07-28T00:00:00.000Z",
    status: "pending"
  };
}

interface InboxRow {
  target: string;
  status: string;
  source_type: string;
  received_at: string;
}

class FakeD1Database {
  readonly settings = new Map<string, string>();
  readonly draftInquiries: DraftInquiryRow[] = [];
  readonly inboxRows: InboxRow[] = [];
  readonly notificationLogs: unknown[] = [];
  readonly executedStatements: string[] = [];
  failInternalIdentitySelect = false;

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  record(sql: string): void {
    this.executedStatements.push(normalizeSql(sql));
  }

  seedDraftInquiry(row: DraftInquiryRow): void {
    this.draftInquiries.push(clone(row));
  }

  seedInbox(row: Omit<InboxRow, "source_type"> & { source_type?: string }): void {
    this.inboxRows.push({ source_type: "user", ...row });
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

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);
    this.db.record(this.sql);

    if (normalized.startsWith("select value from app_settings where key")) {
      const key = String(this.values[0]);
      if (key === "there_auto_reply_paused") {
        return { value: "0" } as T;
      }
      if (key === "internal_line_ids" && this.db.failInternalIdentitySelect) {
        throw new Error("D1_ERROR: temporary app_settings read failure");
      }
      return (this.db.settings.has(key) ? { value: this.db.settings.get(key) } : null) as T | null;
    }

    if (normalized.startsWith("select * from draft_inquiries where line_user_id")) {
      const [lineUserId, text, cutoffIso] = this.values as [string, string, string];
      const row =
        this.db.draftInquiries
          .filter((item) => item.line_user_id === lineUserId && item.text === text && item.created_at >= cutoffIso)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
      return clone(row) as T | null;
    }

    if (normalized.startsWith("select max(imported_at)")) {
      return { last_imported_at: null } as T;
    }

    if (normalized.startsWith("select count(*) as today_imported_count")) {
      return { today_imported_count: 0 } as T;
    }

    if (normalized.startsWith("select count(*) as total") && normalized.includes("from there_inbox")) {
      const since = String(this.values[0]);
      const excluded = new Set(this.values.slice(1).map(String));
      const rows = this.db.inboxRows.filter(
        (row) => row.status === "paused_skip" && row.source_type === "user" && !excluded.has(row.target)
      );
      const last24h = rows.filter((row) => row.received_at >= since).length;
      const latest = rows.map((row) => row.received_at).sort((a, b) => b.localeCompare(a))[0] ?? null;
      return {
        total: rows.length,
        distinct_senders: new Set(rows.map((row) => row.target)).size,
        last_24h: last24h,
        latest_at: latest
      } as T;
    }

    return null;
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);
    this.db.record(this.sql);

    if (normalized.startsWith("select * from draft_inquiries where status")) {
      const status = normalized.includes("status = 'pending'") ? "pending" : String(this.values[0]);
      const excluded = new Set((normalized.includes("status = 'pending'") ? this.values : this.values.slice(1)).map(String));
      return d1Result(
        this.db.draftInquiries
          .filter((row) => row.status === status && !excluded.has(row.line_user_id))
          .sort((a, b) => b.created_at.localeCompare(a.created_at)) as T[]
      );
    }

    if (normalized.startsWith("select * from bookings") || normalized.startsWith("select * from payment_events") || normalized.startsWith("select * from cleaning_dispatches")) {
      return d1Result([]);
    }

    return d1Result([]);
  }

  async run(): Promise<D1Result> {
    const normalized = normalizeSql(this.sql);
    this.db.record(this.sql);

    if (normalized.startsWith("insert into app_settings")) {
      this.db.settings.set(String(this.values[0]), String(this.values[1]));
      return d1Result([], 1);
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
      return d1Result([], 1);
    }

    if (normalized.startsWith("insert into notification_log") || normalized.startsWith("insert or ignore into notification_log")) {
      this.db.notificationLogs.push([...this.values]);
      return d1Result([], 1);
    }

    return d1Result([], 0);
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function hasAppSettingsWrite(db: FakeD1Database): boolean {
  return db.executedStatements.some((sql) => sql.startsWith("insert into app_settings") && sql.includes("on conflict"));
}

async function captureError(action: () => Promise<unknown>): Promise<Error | null> {
  try {
    await action();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function d1Result<T = unknown>(results: T[] = [], changes = 0): D1Result<T> {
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
