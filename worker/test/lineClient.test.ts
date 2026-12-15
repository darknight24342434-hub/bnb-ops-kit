import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import { push, reply, textMessage } from "../src/line/client";
import { sendReliableNotificationPush } from "../src/notifications";

const lineToken = "line-token";

describe("LINE final-mile global pause", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("停令生效時AI小幫手回覆 管家通知 提醒皆送不出且落 skipped 痕", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "1");
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const bangbangReply = await push(env(db), "Uguest", [textMessage("AI小幫手回覆")]);
    const managerNotice = await push(env(db), "Umanager", [textMessage("管家通知")]);
    const reminder = await reply(env(db), "reply-token", [textMessage("入住提醒")]);

    expect([bangbangReply.status, managerNotice.status, reminder.status]).toEqual([423, 423, 423]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.notificationLogs).toHaveLength(3);
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: "Uguest", status: "skipped", error: "global_line_pause" }),
        expect.objectContaining({ target: "Umanager", status: "skipped", error: "global_line_pause" }),
        expect.objectContaining({ target: "/reply", status: "skipped", error: "global_line_pause" })
      ])
    );
  });

  it("停令解除後恢復正常送出", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "0");
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await push(env(db), "Uguest", [textMessage("停令解除")]);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.notificationLogs).toHaveLength(0);
  });

  it("白名單非空時停令仍然有效", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "1");
    db.settings.set("there_reply_allowlist", "Uguest,Umanager");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await push(env(db), "Uguest", [textMessage("白名單內也不得送")]);

    expect(response.status).toBe(423);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({ target: "Uguest", status: "skipped", error: "global_line_pause" })
    ]);
  });
  it("blocks push when global pause lookup throws", async () => {
    const db = new FakeD1();
    db.throwOnSettingsSelect = true;
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await push(env(db), "Uguest", [textMessage("must not send")]);

    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toMatchObject({ error: "global_line_pause_check_failed" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({ target: "Uguest", status: "skipped", error: "global_line_pause_check_failed" })
    ]);
  });

  it("blocks push when DB binding is missing", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await push(env(), "Uguest", [textMessage("must not send")]);

    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toMatchObject({ error: "global_line_pause_db_missing" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks push when global pause setting row is missing", async () => {
    const db = new FakeD1();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await push(env(db), "Uguest", [textMessage("must not send")]);

    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toMatchObject({ error: "global_line_pause_setting_missing" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({ target: "Uguest", status: "skipped", error: "global_line_pause_setting_missing" })
    ]);
  });
});

describe("LINE retry key", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("5xx 重試帶相同 X-Line-Retry-Key", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "0");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("server error", { status: 500 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db), {
      orderNo: "OBE53650100026061602",
      kind: "payment_reminder",
      target: "Uguest",
      messages: [textMessage("付款提醒")],
      payloadPreview: "付款提醒",
      suppressFailureDigest: true
    });
    const retryKeys = lineRetryKeys(fetchMock);

    expect(result).toMatchObject({ status: "sent", attempts: 2, pushStatus: 200 });
    expect(retryKeys).toHaveLength(2);
    expect(retryKeys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(retryKeys[1]).toBe(retryKeys[0]);
  });

  it("重試序列中 retry key 不變", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "0");
    const messages = [textMessage("同一序列")];
    const fetchMock = vi.fn(async () => new Response("server error", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await push(env(db), "Uguest", messages);
    await push(env(db), "Uguest", messages);
    await push(env(db), "Uguest", messages);

    const retryKeys = lineRetryKeys(fetchMock);
    expect(retryKeys.every((key) => typeof key === "string" && key.length > 0)).toBe(true);
    expect(new Set(retryKeys).size).toBe(1);
  });
});

describe("LINE relay routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps direct LINE delivery when only the inbound relay token is configured", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "0");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const testEnv = env(db);
    testEnv.LINE_RELAY_TOKEN = "inbound-relay-secret";

    const response = await push(testEnv, "Uguest", [textMessage("direct")]);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.line.me/v2/bot/message/push",
      expect.any(Object)
    );
  });

  it("fails closed when a relay URL is configured without its token", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "0");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const testEnv = env(db);
    testEnv.LINE_RELAY_URL = "https://relay.example/relay/line/send";

    await expect(push(testEnv, "Uguest", [textMessage("blocked")])).rejects.toThrow(
      "LINE relay is partially configured"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the relay without requiring the LINE channel token locally", async () => {
    const db = new FakeD1();
    db.settings.set("there_auto_reply_paused", "0");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const testEnv = env(db);
    delete testEnv.LINE_CHANNEL_ACCESS_TOKEN;
    testEnv.LINE_RELAY_URL = "https://relay.example/relay/line/send";
    testEnv.LINE_RELAY_TOKEN = "relay-secret";

    const response = await push(testEnv, "Uguest", [textMessage("relayed")]);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://relay.example/relay/line/send",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Line-Relay-Token": "relay-secret" })
      })
    );
  });
});

function env(db?: FakeD1): Env {
  const testEnv: Env = {
    LINE_CHANNEL_ACCESS_TOKEN: lineToken,
    NOTIFICATION_RETRY_DELAYS_MS: "0"
  };
  if (db) {
    testEnv.DB = db as unknown as D1Database;
  }
  return testEnv;
}

function lineRetryKeys(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map((call) => {
    const headers = (call[1] as RequestInit).headers as Record<string, string>;
    return headers["X-Line-Retry-Key"];
  });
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

class FakeD1 {
  readonly settings = new Map<string, string>();
  readonly notificationLogs: NotificationLogRow[] = [];
  throwOnSettingsSelect = false;

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }
}

class FakeStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: FakeD1,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): FakeStatement {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const normalized = normalizeSql(this.sql);
    if (normalized.startsWith("select value from app_settings where key")) {
      if (this.db.throwOnSettingsSelect) {
        throw new Error("d1 temporary failure");
      }
      const value = this.db.settings.get(String(this.values[0]));
      return (value === undefined ? null : { value }) as T | null;
    }
    if (normalized.startsWith("select id, status from notification_log where order_no")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row = this.db.notificationLogs.find(
        (item) => item.order_no === orderNo && item.kind === kind && item.target === target
      );
      return (row ? { id: row.id, status: row.status } : null) as T | null;
    }
    return null;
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
        string | null,
        NotificationLogRow["status"],
        string | null
      ];
      const exists = this.db.notificationLogs.some((item) => item.order_no === orderNo && item.kind === kind && item.target === target);
      if (!exists) {
        this.db.notificationLogs.push({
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
      return d1Result(exists ? 0 : 1);
    }
    if (normalized.startsWith("insert into notification_log")) {
      const [id, orderNo, kind, target, sentAt, updatedAt, payloadPreview, status, error] = this.values as [
        string,
        string,
        string,
        string,
        string,
        string,
        string | null,
        NotificationLogRow["status"],
        string | null
      ];
      this.db.notificationLogs.push({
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
      return d1Result(1);
    }
    if (normalized.includes("set sent_at = ?, updated_at = ?, payload_preview = ?, status = 'retrying'")) {
      const [sentAt, updatedAt, payloadPreview, error, id] = this.values as [string, string, string | null, string | null, string];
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
      return d1Result(row ? 1 : 0);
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
      return d1Result(row ? 1 : 0);
    }
    throw new Error(`Unsupported SQL run: ${this.sql}`);
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function d1Result(changes: number): D1Result {
  return {
    success: true,
    results: [],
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
