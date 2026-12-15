import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredBooking } from "../src/bookings";
import { app } from "../src/index";
import { textMessage } from "../src/line/client";
import { routeLineWebhook, type LineHandlerSet, type LineWebhookBody } from "../src/line/router";
import {
  DAILY_NOTIFICATION_CRON,
  buildCheckinInfoMessage,
  buildPaymentReminderMessage,
  getNotificationFailureSummary,
  handleScheduledNotification,
  recordNotificationNotConfigured,
  runDailyNotificationJob,
  runDoorCodeNotificationJob,
  sendReliableNotificationPush
} from "../src/notifications";
import { createLineSignature } from "../src/line/verify";

const adminToken = "unit-test-token";
const lineSecret = "unit-test-channel-secret";
const lineToken = "line-token";
const todayAtTaipei10 = new Date("2026-07-07T02:00:00.000Z");

describe("booking LINE binding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("lets admins bind line_user_id and returns 404 for missing bookings", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "OBE53650100026061602" }));

    const bindResponse = await adminPost(db, "/admin/bookings/OBE53650100026061602/bind-line", {
      line_user_id: "UmanagerBound"
    });
    const bindJson = (await bindResponse.json()) as StoredBooking;
    const missingResponse = await adminPost(db, "/admin/bookings/OBE00000000000000000/bind-line", {
      line_user_id: "UmanagerBound"
    });

    expect(bindResponse.status).toBe(200);
    expect(bindJson.line_user_id).toBe("UmanagerBound");
    expect(db.bookings.get("OBE53650100026061602")?.line_user_id).toBe("UmanagerBound");
    expect(missingResponse.status).toBe(404);
  });

  it("auto-binds a real OBE order number from a 1:1 text message", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "OBE53650100026061602" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("我的訂單 OBE53650100026061602"));
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["booking_line_bound"]);
    expect(db.bookings.get("OBE53650100026061602")?.line_user_id).toBe("Ucustomer");
    expect(replyTexts(fetchMock)).toEqual(["已為您綁定訂單 OBE53650100026061602"]);
  });

  it("does not overwrite an order already bound to another user", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "OBE53650100026061602", line_user_id: "Uother" }));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await signedWebhook(db, textWebhook("OBE53650100026061602"));
    const json = (await response.json()) as { result: { handled: string[] } };

    expect(response.status).toBe(200);
    expect(json.result.handled).toEqual(["booking_line_bound_to_other"]);
    expect(db.bookings.get("OBE53650100026061602")?.line_user_id).toBe("Uother");
    expect(replyTexts(fetchMock)).toEqual(["此訂單已綁定其他 LINE，請聯繫管家協助。"]);
  });

  it("passes non-order 1:1 text through the existing text handler", async () => {
    const db = new FakeD1Database();
    const handlers: LineHandlerSet = {
      onText: vi.fn(async () => ({ handled: true as const, kind: "text" })),
      onImage: vi.fn(async () => ({ handled: true as const, kind: "image" })),
      onPostback: vi.fn(async () => ({ handled: true as const, kind: "postback" }))
    };

    const result = await routeLineWebhook(textWebhook("查詢資料"), env(db), handlers);

    expect(result.handled).toEqual(["text"]);
    expect(handlers.onText).toHaveBeenCalledTimes(1);
  });
});

describe("manual deposit reminder endpoint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not report already_sent when the existing deposit reminder log was not actually delivered", async () => {
    const db = new FakeD1Database();
    db.seedSetting("there_reply_allowlist", "Udeposit");
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061609",
        checkin_date: "2026-07-09",
        line_user_id: "Udeposit"
      })
    );
    db.seedNotificationLog({
      id: "log-deposit-failed",
      order_no: "OBE53650100026061609",
      kind: "deposit_reminder",
      target: "Udeposit",
      sent_at: "2026-07-07T01:00:00.000Z",
      updated_at: "2026-07-07T01:00:00.000Z",
      payload_preview: "付款提醒：07/09 入住訂單請確認訂金或尾款",
      status: "failed",
      error: "line_push_400"
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));

    const response = await adminPost(db, "/admin/there/deposit-reminder", {
      order_no: "OBE53650100026061609"
    });
    const json = (await response.json()) as { ok: false; error: string; already_sent?: boolean };

    expect(response.status).toBe(400);
    expect(json).toEqual({ ok: false, error: "push_failed" });
    expect(json.already_sent).not.toBe(true);
    expect(db.notificationLogs.find((log) => log.id === "log-deposit-failed")).toMatchObject({
      status: "failed",
      error: "line_push_400"
    });
  });
});

describe("notification cron jobs", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Job A sends payment reminders once, logs after push, and reports unbound orders to manager list", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061601",
        checkin_date: "2026-07-07",
        line_user_id: "Utoday",
        amount_unpaid: 18800
      })
    );
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061604",
        checkin_date: "2026-07-08",
        line_user_id: "UlateImport",
        amount_unpaid: 9800
      })
    );
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkin_date: "2026-07-10",
        line_user_id: "Ubound",
        amount_unpaid: 28800
      })
    );
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061603",
        checkin_date: "2026-07-10",
        line_user_id: null
      })
    );
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061605",
        checkin_date: "2026-07-11",
        line_user_id: "Uoutside"
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const firstSummary = await runDailyNotificationJob(db as unknown as D1Database, env(db), todayAtTaipei10);
    const secondSummary = await runDailyNotificationJob(db as unknown as D1Database, env(db), todayAtTaipei10);

    expect(firstSummary.sent).toBe(4);
    expect(firstSummary.missingLineUser).toEqual(["OBE53650100026061603"]);
    expect(firstSummary.managerDigest).toBe("not_configured");
    expect(secondSummary.sent).toBe(0);
    expect(secondSummary.skippedAlreadySent).toBe(4);
    const texts = pushTexts(fetchMock);
    const paymentTexts = texts.filter((text) => text.includes("押金 3000"));
    expect(texts).toHaveLength(4);
    expect(paymentTexts).toHaveLength(3);
    expect(paymentTexts.join("\n")).toContain("訂單編號：OBE53650100026061601");
    expect(paymentTexts.join("\n")).toContain("訂單編號：OBE53650100026061604");
    expect(paymentTexts.join("\n")).toContain("訂單編號：OBE53650100026061602");
    expect(texts.join("\n")).not.toContain("OBE53650100026061605");
    expect(db.notificationLogs).toHaveLength(7);
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order_no: "OBE53650100026061601",
          kind: "payment_reminder",
          target: "Utoday"
        }),
        expect.objectContaining({
          order_no: "OBE53650100026061604",
          kind: "payment_reminder",
          target: "UlateImport"
        }),
        expect.objectContaining({
          order_no: "OBE53650100026061602",
          kind: "payment_reminder",
          target: "Ubound"
        }),
        expect.objectContaining({
          order_no: "OBE53650100026061601",
          kind: "checkin_info",
          target: "Utoday"
        }),
        expect.objectContaining({
          order_no: "skipped:manager_digest:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
          kind: "manager_digest",
          target: "MANAGER_NOTIFY_TARGET_not_configured",
          status: "skipped",
          error: "MANAGER_NOTIFY_TARGET_not_configured"
        }),
        expect.objectContaining({
          order_no: "skipped:import_reminder:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
          kind: "import_reminder",
          target: "MANAGER_NOTIFY_TARGET_not_configured",
          status: "skipped",
          error: "MANAGER_NOTIFY_TARGET_not_configured"
        }),
        expect.objectContaining({
          order_no: "skipped:notification_failure_digest:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
          kind: "notification_failure_digest",
          target: "MANAGER_NOTIFY_TARGET_not_configured",
          status: "skipped",
          error: "MANAGER_NOTIFY_TARGET_not_configured"
        })
      ])
    );
  });

  it("scheduled handler dispatches the 02:00 UTC cron to Job A", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkin_date: "2026-07-10",
        line_user_id: "Ubound"
      })
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    const summary = await handleScheduledNotification(DAILY_NOTIFICATION_CRON, env(db), todayAtTaipei10);

    expect(summary?.job).toBe("daily");
    expect(summary?.sent).toBe(1);
  });

  it("lets admins manually run daily and door_code notification jobs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(todayAtTaipei10);
    const dailyDb = new FakeD1Database();
    dailyDb.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkin_date: "2026-07-10",
        line_user_id: "Ubound"
      })
    );
    const doorCodeDb = new FakeD1Database();
    doorCodeDb.seedBooking(
      booking({
        order_no: "OBE53650100026061603",
        checkin_date: "2026-07-07",
        line_user_id: "Udoor",
        door_code: "9876#"
      })
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    const dailyResponse = await adminPost(dailyDb, "/admin/notifications/run", { job: "daily" });
    const dailyJson = (await dailyResponse.json()) as { job: string; sent: number };
    const doorCodeResponse = await adminPost(doorCodeDb, "/admin/notifications/run", { job: "door_code" });
    const doorCodeJson = (await doorCodeResponse.json()) as { job: string; sent: number };

    expect(dailyResponse.status).toBe(200);
    expect(dailyJson).toMatchObject({ job: "daily", sent: 1 });
    expect(doorCodeResponse.status).toBe(200);
    expect(doorCodeJson).toMatchObject({ job: "door_code", sent: 1 });
  });

  it("protects manual notification runs and rejects unknown jobs", async () => {
    const db = new FakeD1Database();

    const unauthorized = await app.request(
      "/admin/notifications/run",
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({ job: "daily" })
      },
      env(db)
    );
    const invalidJob = await adminPost(db, "/admin/notifications/run", { job: "weekly" });

    expect(unauthorized.status).toBe(401);
    expect(invalidJob.status).toBe(400);
    await expect(invalidJob.json()).resolves.toMatchObject({ ok: false, error: "invalid_job" });
  });

  it("Job B sends door_code only when manually present and remains idempotent", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkin_date: "2026-07-07",
        line_user_id: "Ubound",
        door_code: "1234#"
      })
    );
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061603",
        checkin_date: "2026-07-07",
        line_user_id: "Unocode",
        door_code: null
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const firstSummary = await runDoorCodeNotificationJob(db as unknown as D1Database, env(db), todayAtTaipei10);
    const secondSummary = await runDoorCodeNotificationJob(db as unknown as D1Database, env(db), todayAtTaipei10);

    expect(firstSummary.sent).toBe(1);
    expect(firstSummary.missingDoorCode).toEqual(["OBE53650100026061603"]);
    expect(secondSummary.sent).toBe(0);
    expect(secondSummary.skippedAlreadySent).toBe(1);
    expect(pushTexts(fetchMock)).toEqual([
      expect.stringContaining("門鎖密碼：1234#")
    ]);
    expect(db.notificationLogs).toHaveLength(3);
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order_no: "OBE53650100026061602",
          kind: "door_code",
          target: "Ubound"
        }),
        expect.objectContaining({
          order_no: "skipped:manager_digest:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
          kind: "manager_digest",
          target: "MANAGER_NOTIFY_TARGET_not_configured",
          status: "skipped",
          error: "MANAGER_NOTIFY_TARGET_not_configured"
        }),
        expect.objectContaining({
          order_no: "skipped:notification_failure_digest:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
          kind: "notification_failure_digest",
          target: "MANAGER_NOTIFY_TARGET_not_configured",
          status: "skipped",
          error: "MANAGER_NOTIFY_TARGET_not_configured"
        })
      ])
    );
  });

  it("reminds the manager once when no OwlTing import happened today", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkin_date: "2026-07-08",
        line_user_id: "Ubound",
        imported_at: "2026-07-06T15:59:00.000Z"
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const firstSummary = await runDailyNotificationJob(
      db as unknown as D1Database,
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }),
      new Date("2026-07-07T02:00:00.000Z")
    );
    const secondSummary = await runDailyNotificationJob(
      db as unknown as D1Database,
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }),
      new Date("2026-07-07T02:00:00.000Z")
    );
    const importLogs = db.notificationLogs.filter((log) => log.kind === "import_reminder");

    expect(firstSummary.importReminder).toBe("sent");
    expect(secondSummary.importReminder).toBe("already_sent");
    const importReminderTexts = pushTexts(fetchMock).filter((text) => text.includes("今日尚未匯入奧丁丁訂單"));
    expect(importReminderTexts).toHaveLength(1);
    expect(importReminderTexts[0]).toContain("今日尚未匯入奧丁丁訂單");
    expect(importLogs).toHaveLength(1);
    expect(importLogs[0]).toMatchObject({
      order_no: "import_reminder:2026-07-07",
      kind: "import_reminder",
      target: "Umanager"
    });
  });

  it("does not remind when bookings were already imported today", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061603",
        checkin_date: "2026-07-08",
        line_user_id: "Ubound",
        imported_at: "2026-07-07T02:30:00.000Z"
      })
    );
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const summary = await runDailyNotificationJob(
      db as unknown as D1Database,
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }),
      new Date("2026-07-07T03:00:00.000Z")
    );

    expect(summary.importReminder).toBe("not_needed");
    expect(pushTexts(fetchMock).filter((text) => text.includes("今日尚未匯入奧丁丁訂單"))).toHaveLength(0);
    expect(db.notificationLogs.some((log) => log.kind === "import_reminder")).toBe(false);
  });

  it("clears old door_code logs when the manager changes the code on checkin day", async () => {
    const db = new FakeD1Database();
    db.seedBooking(
      booking({
        order_no: "OBE53650100026061602",
        checkin_date: "2026-07-07",
        line_user_id: "Ubound",
        door_code: "1234#"
      })
    );
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

    await runDoorCodeNotificationJob(db as unknown as D1Database, env(db), todayAtTaipei10);
    const updateResponse = await adminPost(db, "/admin/bookings/OBE53650100026061602/door-code", {
      door_code: "5678#"
    });
    await runDoorCodeNotificationJob(db as unknown as D1Database, env(db), todayAtTaipei10);

    expect(updateResponse.status).toBe(200);
    const doorCodeLogs = db.notificationLogs.filter((log) => log.kind === "door_code");
    expect(doorCodeLogs).toHaveLength(1);
    expect(doorCodeLogs[0].payload_preview).toContain("5678#");
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order_no: "skipped:notification_failure_digest:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
          kind: "notification_failure_digest",
          target: "MANAGER_NOTIFY_TARGET_not_configured",
          status: "skipped",
          error: "MANAGER_NOTIFY_TARGET_not_configured"
        })
      ])
    );
  });
});

describe("notification templates and admin protection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps payment/checkin templates inside R8 red lines", () => {
    const row = booking({
      order_no: "OBE53650100026061602",
      checkin_date: "2026-07-07",
      checkout_date: "2026-07-08",
      building: "範例三館",
      room_type_raw: "範例三館-範例風格三 大棟 * 1",
      door_code: "1234#"
    });

    const paymentMessage = buildPaymentReminderMessage(row);
    const checkinMessage = buildCheckinInfoMessage(row);

    expect(paymentMessage).toContain("押金 3000");
    expect(paymentMessage).toContain("訂單編號：OBE53650100026061602");
    expect(checkinMessage).toContain("範例縣範例鄉範例路一段30號");
    expect(checkinMessage).toContain("入住時間：當日下午 15:00 以後");
    expect(checkinMessage).toContain("退房時間：隔日上午 11:00 以前");
    expect(checkinMessage).not.toContain("1234#");
    expect(checkinMessage).not.toContain("門鎖密碼");
  });

  it("resolves building addresses for confirmed halls including hall 4 direct confirmation", () => {
    const cases = [
      ["範例一館", "範例縣範例鄉範例路一段10號"],
      ["範例二館", "範例縣範例鄉範例路一段20號"],
      ["範例三館", "範例縣範例鄉範例路一段30號"],
      ["範例四館", "範例縣範例鄉範例路一段40號"],
      ["四館", "範例縣範例鄉範例路一段40號"]
    ] as const;

    for (const [building, expectedAddress] of cases) {
      expect(buildCheckinInfoMessage(booking({ building, room_type_raw: `${building}-測試房型` }))).toContain(
        `館別地址：${expectedAddress}`
      );
    }
  });

  it("asks guests to confirm unpaid amount when manual bookings report null or non-positive values", () => {
    for (const amount_unpaid of [0, -100, null]) {
      const message = buildPaymentReminderMessage(booking({ amount_unpaid }));

      expect(message).toContain("未收金額：請與管家確認");
      expect(message).not.toContain("未收金額：0 元");
      expect(message).not.toContain("未收金額：【待業主補：尾款金額】");
    }
  });

  it("protects new admin endpoints and rejects malformed JSON", async () => {
    const db = new FakeD1Database();
    db.seedBooking(booking({ order_no: "OBE53650100026061602" }));

    const unauthorized = await app.request(
      "/admin/bookings/OBE53650100026061602/door-code",
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: "{}"
      },
      env(db)
    );
    const malformed = await app.request(
      "/admin/bookings/OBE53650100026061602/bind-line",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken,
          "content-type": "application/json"
        },
        body: "{\"line_user_id\":"
      },
      env(db)
    );

    expect(unauthorized.status).toBe(401);
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toEqual({ ok: false, error: "invalid_json" });
  });

  it("test-push reports missing manager target and writes a skipped notification_log", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.request(
      "/admin/notifications/test-push",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: false, error: "manager_target_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.notificationLogs).toEqual([
      expect.objectContaining({
        kind: "manager_manual",
        target: "MANAGER_NOTIFY_TARGET_not_configured",
        status: "skipped",
        error: "MANAGER_NOTIFY_TARGET_not_configured"
      })
    ]);
  });

  it("dedupes not_configured logs by kind and reason for one hour, then writes the next hour", async () => {
    const db = new FakeD1Database();

    const first = await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "manager_manual",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T02:10:00.000Z"
    });
    const duplicate = await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "manager_manual",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T02:59:00.000Z"
    });
    const nextHour = await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "manager_manual",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T03:00:00.000Z"
    });

    expect([first, duplicate, nextHour]).toEqual([true, false, true]);
    expect(db.notificationLogs).toHaveLength(2);
    expect(db.notificationLogs.map((log) => log.order_no)).toEqual([
      "skipped:manager_manual:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T02",
      "skipped:manager_manual:MANAGER_NOTIFY_TARGET_not_configured:2026-07-07T03"
    ]);
  });

  it("keeps scoped not_configured logs separate for discrete payment events in the same hour", async () => {
    const db = new FakeD1Database();

    const first = await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "payment_event",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T02:10:00.000Z",
      scopeId: "payment-event-a"
    });
    const second = await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "payment_event",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T02:20:00.000Z",
      scopeId: "payment-event-b"
    });
    const duplicate = await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "payment_event",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T02:30:00.000Z",
      scopeId: "payment-event-a"
    });

    expect([first, second, duplicate]).toEqual([true, true, false]);
    expect(db.notificationLogs.map((log) => log.order_no)).toEqual([
      "skipped:payment_event:MANAGER_NOTIFY_TARGET_not_configured:payment-event-a",
      "skipped:payment_event:MANAGER_NOTIFY_TARGET_not_configured:payment-event-b"
    ]);
  });

  it("does not count skipped rows as notification failures", async () => {
    const db = new FakeD1Database();
    await recordNotificationNotConfigured(db as unknown as D1Database, {
      kind: "manager_manual",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: "2026-07-07T02:10:00.000Z"
    });

    const summary = await getNotificationFailureSummary(
      db as unknown as D1Database,
      new Date("2026-07-07T02:20:00.000Z"),
      60
    );

    expect(db.notificationLogs[0]).toMatchObject({ target: "MANAGER_NOTIFY_TARGET_not_configured", status: "skipped" });
    expect(summary.failed_count).toBe(0);
    expect(summary.latest_error).toBeNull();
  });

  it("sends a recovery failure digest after consecutive notification failures recover", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog({
      id: "failed-1",
      order_no: "failed:1",
      kind: "payment_event",
      target: "Umanager",
      sent_at: "2026-07-07T00:00:00.000Z",
      payload_preview: "failed",
      status: "failed",
      error: "line_push_500"
    });
    db.seedNotificationLog({
      id: "failed-2",
      order_no: "failed:2",
      kind: "payment_event",
      target: "Umanager",
      sent_at: "2026-07-07T01:00:00.000Z",
      payload_preview: "failed",
      status: "failed",
      error: "line_push_500"
    });
    db.seedNotificationLog({
      id: "failed-3",
      order_no: "failed:3",
      kind: "payment_event",
      target: "Umanager",
      sent_at: "2026-07-07T02:00:00.000Z",
      payload_preview: "failed",
      status: "failed",
      error: "line_push_400"
    });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "recovered:1",
      kind: "manager_manual",
      target: "Umanager",
      messages: [{ type: "text", text: "recovered" }],
      sentAt: "2026-07-07T08:00:00.000Z",
      payloadPreview: "recovered"
    });

    expect(result.status).toBe("sent");
    const digestText = pushTexts(fetchMock).find((text) => text.includes("通知管道已恢復"));
    expect(digestText).toContain("連續失敗 3 則");
    expect(digestText).toContain("約 480 分鐘");
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order_no: "notification_failure_digest:2026-07-07T08",
          kind: "notification_failure_digest",
          target: "Umanager",
          status: "sent"
        }),
        expect.objectContaining({
          order_no: "recovered:1",
          kind: "manager_manual",
          target: "Umanager",
          status: "sent"
        })
      ])
    );
  });

  it("recovery digest ignores skipped rows between failures and success", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog(notificationLog("failed:skip:1", "failed", "2026-07-07T07:00:00.000Z"));
    db.seedNotificationLog(notificationLog("skipped:skip", "skipped", "2026-07-07T07:05:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:skip:2", "failed", "2026-07-07T07:10:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:skip:3", "failed", "2026-07-07T07:20:00.000Z"));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "recovered:skip",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("recovered skipped")],
      sentAt: "2026-07-07T08:00:00.000Z",
      payloadPreview: "recovered skipped"
    });

    expect(result.status).toBe("sent");
    expect(db.notificationLogs.some((log) => log.kind === "notification_failure_digest")).toBe(true);
  });

  it("recovery digest ignores retrying rows between failures and success", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog(notificationLog("failed:retrying:1", "failed", "2026-07-07T07:00:00.000Z"));
    db.seedNotificationLog(notificationLog("retrying:middle", "retrying", "2026-07-07T07:05:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:retrying:2", "failed", "2026-07-07T07:10:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:retrying:3", "failed", "2026-07-07T07:20:00.000Z"));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "recovered:retrying",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("recovered retrying")],
      sentAt: "2026-07-07T08:00:00.000Z",
      payloadPreview: "recovered retrying"
    });

    expect(result.status).toBe("sent");
    expect(db.notificationLogs.some((log) => log.kind === "notification_failure_digest")).toBe(true);
  });

  it("recovery digest spans hours when failures are truly consecutive", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog(notificationLog("failed:hour:1", "failed", "2026-07-07T06:50:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:hour:2", "failed", "2026-07-07T07:10:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:hour:3", "failed", "2026-07-07T07:55:00.000Z"));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "recovered:hour",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("recovered hour")],
      sentAt: "2026-07-07T08:05:00.000Z",
      payloadPreview: "recovered hour"
    });

    expect(result.status).toBe("sent");
    expect(db.notificationLogs.some((log) => log.kind === "notification_failure_digest")).toBe(true);
  });

  it("recovery digest does not cross a real sent row even when updated_at equals sent_at like production inserts", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog(notificationLog("failed:prod:1", "failed", "2026-07-07T07:00:00.000Z"));
    db.seedNotificationLog(notificationLog("sent:prod:break", "sent", "2026-07-07T07:05:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:prod:2", "failed", "2026-07-07T07:10:00.000Z"));
    db.seedNotificationLog(notificationLog("failed:prod:3", "failed", "2026-07-07T07:20:00.000Z"));
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "recovered:prod",
      kind: "manager_manual",
      target: "Umanager",
      messages: [textMessage("recovered prod")],
      sentAt: "2026-07-07T08:00:00.000Z",
      payloadPreview: "recovered prod"
    });

    expect(result.status).toBe("sent");
    expect(db.notificationLogs.some((log) => log.kind === "notification_failure_digest")).toBe(false);
  });

  it("sends a recovery failure digest when the recovered notification had a retrying row", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog({
      id: "failed-retry-1",
      order_no: "failed:retry:1",
      kind: "payment_event",
      target: "Umanager",
      sent_at: "2026-07-07T05:00:00.000Z",
      payload_preview: "failed",
      status: "failed",
      error: "line_push_500"
    });
    db.seedNotificationLog({
      id: "failed-retry-2",
      order_no: "failed:retry:2",
      kind: "payment_event",
      target: "Umanager",
      sent_at: "2026-07-07T06:00:00.000Z",
      payload_preview: "failed",
      status: "failed",
      error: "line_push_500"
    });
    db.seedNotificationLog({
      id: "failed-retry-3",
      order_no: "failed:retry:3",
      kind: "payment_event",
      target: "Umanager",
      sent_at: "2026-07-07T07:00:00.000Z",
      payload_preview: "failed",
      status: "failed",
      error: "line_push_503"
    });
    db.seedNotificationLog({
      id: "current-retrying",
      order_no: "recovered:retry",
      kind: "manager_manual",
      target: "Umanager",
      sent_at: "2026-07-07T08:00:00.000Z",
      payload_preview: "retrying",
      status: "retrying",
      error: "line_push_503"
    });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "recovered:retry",
      kind: "manager_manual",
      target: "Umanager",
      messages: [{ type: "text", text: "recovered retry" }],
      sentAt: "2026-07-07T08:00:00.000Z",
      payloadPreview: "recovered retry"
    });

    expect(result.status).toBe("sent");
    expect(pushTexts(fetchMock).some((text) => text.includes("3"))).toBe(true);
    expect(db.notificationLogs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          order_no: "notification_failure_digest:2026-07-07T08",
          kind: "notification_failure_digest",
          status: "sent"
        }),
        expect.objectContaining({
          id: "current-retrying",
          order_no: "recovered:retry",
          status: "sent",
          error: null
        })
      ])
    );
  });

  it("does not send a recovery failure digest during normal successful notification flow", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog({
      id: "sent-previous",
      order_no: "sent:previous",
      kind: "manager_manual",
      target: "Umanager",
      sent_at: "2026-07-07T07:00:00.000Z",
      payload_preview: "ok",
      status: "sent",
      error: null
    });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await sendReliableNotificationPush(db as unknown as D1Database, env(db, { MANAGER_NOTIFY_TARGET: "Umanager" }), {
      orderNo: "sent:current",
      kind: "manager_manual",
      target: "Umanager",
      messages: [{ type: "text", text: "normal" }],
      sentAt: "2026-07-07T08:00:00.000Z",
      payloadPreview: "normal"
    });

    expect(pushTexts(fetchMock)).toEqual(["normal"]);
    expect(db.notificationLogs.some((log) => log.kind === "notification_failure_digest")).toBe(false);
  });

  it("uses atomic INSERT OR IGNORE for not_configured logs", async () => {
    const sqlCalls: string[] = [];
    const db = {
      prepare(sql: string) {
        sqlCalls.push(normalizeSql(sql));
        return {
          bind() {
            return this;
          },
          async run() {
            return d1Result([], 0);
          }
        };
      }
    } as unknown as D1Database;

    await expect(
      recordNotificationNotConfigured(db, {
        kind: "manager_manual",
        error: "MANAGER_NOTIFY_TARGET_not_configured",
        sentAt: "2026-07-07T02:10:00.000Z"
      })
    ).resolves.toBe(false);
    expect(sqlCalls[0]).toContain("insert or ignore into notification_log");
  });

  it("does not throw when not_configured logging fails", async () => {
    const db = {
      prepare() {
        throw new Error("D1_ERROR: UNIQUE constraint failed: notification_log.order_no");
      }
    } as unknown as D1Database;

    await expect(
      recordNotificationNotConfigured(db, {
        kind: "manager_manual",
        error: "MANAGER_NOTIFY_TARGET_not_configured",
        sentAt: "2026-07-07T02:10:00.000Z"
      })
    ).resolves.toBe(false);
  });

  it("test-push sends to MANAGER_NOTIFY_TARGET and still does not write notification_log", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.request(
      "/admin/notifications/test-push",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, push_status: 202 });
    expect(pushTexts(fetchMock)).toHaveLength(1);
    expect(pushTexts(fetchMock)[0]).toContain("測試通知");
    expect(db.notificationLogs).toHaveLength(0);
  });

  it("notify-manager protects admin token, validates text, and pushes to manager", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const unauthorized = await app.request(
      "/admin/notify-manager",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" })
      },
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" })
    );
    const invalid = await adminPost(db, "/admin/notify-manager", { text: "   " });
    const missingTarget = await app.request(
      "/admin/notify-manager",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken,
          "content-type": "application/json"
        },
        body: JSON.stringify({ text: "通知測試" })
      },
      env(db)
    );
    const ok = await app.request(
      "/admin/notify-manager",
      {
        method: "POST",
        headers: {
          "x-admin-token": adminToken,
          "content-type": "application/json"
        },
        body: JSON.stringify({ text: "管家通知測試" })
      },
      env(db, { MANAGER_NOTIFY_TARGET: "Umanager" })
    );

    expect(unauthorized.status).toBe(401);
    expect(invalid.status).toBe(400);
    await expect(missingTarget.json()).resolves.toEqual({ ok: false, error: "manager_target_not_configured" });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ ok: true, push_status: 202 });
    expect(pushTexts(fetchMock)).toEqual(["管家通知測試"]);
  });

  it("allows the dedicated Odin token to send import-status notifications", async () => {
    const db = new FakeD1Database();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.request(
      "/admin/notify-manager",
      {
        method: "POST",
        headers: {
          "x-admin-token": "odin-service-token",
          "content-type": "application/json"
        },
        body: JSON.stringify({ text: "Odin import status" })
      },
      env(db, {
        ADMIN_API_TOKEN: adminToken,
        ODIN_IMPORT_TOKEN: "odin-service-token",
        MANAGER_NOTIFY_TARGET: "Umanager"
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, push_status: 202 });
    expect(pushTexts(fetchMock)).toEqual(["Odin import status"]);
  });

  it("lists notification_log entries for the requested Taipei date", async () => {
    const db = new FakeD1Database();
    db.seedNotificationLog({
      id: "log-1",
      order_no: "OBE53650100026061602",
      kind: "payment_reminder",
      target: "Ubound",
      sent_at: "2026-07-07T02:00:00.000Z",
      payload_preview: "preview"
    });

    const response = await app.request(
      "/admin/notification-log?date=2026-07-07",
      {
        method: "GET",
        headers: {
          "x-admin-token": adminToken
        }
      },
      env(db)
    );
    const rows = (await response.json()) as NotificationLogRow[];

    expect(response.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0].order_no).toBe("OBE53650100026061602");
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
    env(db)
  );
}

async function signedWebhook(db: FakeD1Database, body: LineWebhookBody): Promise<Response> {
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
    env(db)
  );
}

function textWebhook(text: string): LineWebhookBody {
  return {
    events: [
      {
        type: "message",
        replyToken: "reply-token",
        source: {
          type: "user",
          userId: "Ucustomer"
        },
        timestamp: Date.parse("2026-07-07T01:00:00.000Z"),
        message: {
          id: "text-message-1",
          type: "text",
          text
        }
      }
    ]
  };
}

function env(db: FakeD1Database, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ADMIN_API_TOKEN: adminToken,
    LINE_CHANNEL_SECRET: lineSecret,
    LINE_CHANNEL_ACCESS_TOKEN: lineToken,
    DB: db as unknown as D1Database,
    ...overrides
  };
}

function booking(overrides: Partial<StoredBooking> = {}): StoredBooking {
  return {
    order_no: "OBE53650100026061602",
    ordered_at: null,
    checkin_date: "2026-07-07",
    checkout_date: "2026-07-08",
    customer_last_name: "王",
    customer_first_name: "小明",
    room_type_raw: "範例三館-範例風格三 大棟 * 1",
    building: "範例三館",
    project_amount: null,
    room_revenue: null,
    venue_consumption: null,
    resale_product: null,
    extra_item: null,
    other_amount: null,
    addon_amount: null,
    discount_amount: null,
    total_amount: 34400,
    amount_received: 5600,
    amount_unpaid: 28800,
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

function notificationLog(orderNo: string, status: NotificationLogRow["status"], sentAt: string): NotificationLogRow {
  return {
    id: orderNo,
    order_no: orderNo,
    kind: "manager_manual",
    target: "Umanager",
    sent_at: sentAt,
    updated_at: sentAt,
    payload_preview: orderNo,
    status,
    error: status === "failed" ? "line_push_500" : null
  };
}

interface NotificationLogRow {
  id: string;
  order_no: string;
  kind: string;
  target: string;
  sent_at: string;
  updated_at?: string;
  payload_preview: string | null;
  status?: "sent" | "failed" | "retrying" | "skipped";
  error?: string | null;
}

interface ReplyStateRow {
  conversation_id: string;
  status: string;
  claimed_by: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

class FakeD1Database {
  readonly settings = new Map<string, string>();
  readonly bookings = new Map<string, StoredBooking>();
  readonly notificationLogs: NotificationLogRow[] = [];
  readonly replyStates = new Map<string, ReplyStateRow>();
  readonly replyReviews = new Map<string, Record<string, unknown>>();

  prepare(sql: string): FakeD1PreparedStatement {
    return new FakeD1PreparedStatement(this, sql);
  }

  seedBooking(row: StoredBooking): void {
    this.bookings.set(row.order_no, clone(row));
  }

  seedSetting(key: string, value: string): void {
    this.settings.set(key, value);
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

    if (normalized.startsWith("update bookings set line_user_id")) {
      const [lineUserId, orderNo] = this.values as [string, string];
      const row = this.db.bookings.get(orderNo);
      if (row) {
        this.db.seedBooking({ ...row, line_user_id: lineUserId });
      }
      return d1Result();
    }

    if (normalized.startsWith("update bookings set door_code")) {
      const [doorCode, orderNo] = this.values as [string | null, string];
      const row = this.db.bookings.get(orderNo);
      if (row) {
        this.db.seedBooking({ ...row, door_code: doorCode });
      }
      return d1Result();
    }

    if (normalized.startsWith("delete from notification_log where order_no")) {
      const [orderNo] = this.values as [string];
      for (let index = this.db.notificationLogs.length - 1; index >= 0; index -= 1) {
        const row = this.db.notificationLogs[index];
        if (row.order_no === orderNo && row.kind === "door_code") {
          this.db.notificationLogs.splice(index, 1);
        }
      }
      return d1Result();
    }

    if (normalized.startsWith("insert into app_settings")) {
      this.db.settings.set(String(this.values[0]), String(this.values[1]));
      return d1Result([], 1);
    }

    if (normalized.startsWith("insert into conversation_reply_states")) {
      const [conversationId, status, claimedBy, reason, createdAt, updatedAt] = this.values as [
        string,
        string,
        string | null,
        string | null,
        string,
        string
      ];
      if (normalized.includes("do nothing") && this.db.replyStates.has(conversationId)) {
        return d1Result([], 0);
      }
      const existing = this.db.replyStates.get(conversationId);
      this.db.replyStates.set(conversationId, {
        conversation_id: conversationId,
        status,
        claimed_by: claimedBy,
        reason,
        created_at: existing?.created_at ?? createdAt,
        updated_at: updatedAt
      });
      return d1Result([], 1);
    }

    if (normalized.startsWith("insert into reply_review_items")) {
      const [
        id,
        conversationId,
        sourceMessageId,
        sourceText,
        draftText,
        draftKind,
        status,
        sentAt,
        lineStatus,
        blockedReason,
        finalText,
        annotation,
        createdAt,
        updatedAt
      ] = this.values;
      this.db.replyReviews.set(String(id), {
        id,
        conversation_id: conversationId,
        source_message_id: sourceMessageId,
        source_text: sourceText,
        draft_text: draftText,
        draft_kind: draftKind,
        status,
        decision: null,
        decided_by: null,
        decided_at: null,
        sent_at: sentAt,
        line_status: lineStatus,
        blocked_reason: blockedReason,
        final_text: finalText,
        annotation,
        created_at: createdAt,
        updated_at: updatedAt
      });
      return d1Result([], 1);
    }

    if (normalized.startsWith("update reply_review_items set status = 'sent'")) {
      const [sentAt, lineStatus, finalText, updatedAt, id] = this.values;
      const row = this.db.replyReviews.get(String(id));
      if (row) {
        row.status = "sent";
        row.sent_at = sentAt;
        row.line_status = lineStatus;
        row.final_text = finalText;
        row.blocked_reason = null;
        row.updated_at = updatedAt;
      }
      return d1Result([], row ? 1 : 0);
    }

    if (normalized.startsWith("update reply_review_items set status = 'failed'")) {
      const [lineStatus, blockedReason, updatedAt, id] = this.values;
      const row = this.db.replyReviews.get(String(id));
      if (row) {
        row.status = "failed";
        row.line_status = lineStatus;
        row.blocked_reason = blockedReason;
        row.final_text = null;
        row.updated_at = updatedAt;
      }
      return d1Result([], row ? 1 : 0);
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
        NotificationLogRow["status"] | undefined,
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
      return d1Result([], row ? 1 : 0);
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

    if (normalized.startsWith("select * from bookings where order_no")) {
      return clone(this.db.bookings.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select value from app_settings where key")) {
      const key = String(this.values[0]);
      if (key === "there_auto_reply_paused") {
        return { value: "0" } as T;
      }
      return (this.db.settings.has(key) ? { value: this.db.settings.get(key) } : null) as T | null;
    }

    if (normalized.startsWith("select * from conversation_reply_states where conversation_id")) {
      return clone(this.db.replyStates.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select * from reply_review_items where id")) {
      return clone(this.db.replyReviews.get(String(this.values[0])) ?? null) as T | null;
    }

    if (normalized.startsWith("select id, status from notification_log where order_no")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row =
        this.db.notificationLogs.find(
          (log) =>
            log.order_no === orderNo &&
            log.kind === kind &&
            log.target === target &&
            (!normalized.includes("status = 'sent'") || log.status === "sent")
        ) ?? null;
      return (row ? { id: row.id, status: row.status ?? "sent" } : null) as T | null;
    }

    if (normalized.startsWith("select id from notification_log where order_no")) {
      const [orderNo, kind, target] = this.values as [string, string, string];
      const row =
        this.db.notificationLogs.find(
          (log) =>
            log.order_no === orderNo &&
            log.kind === kind &&
            log.target === target &&
            (!normalized.includes("status = 'sent'") || log.status === "sent")
        ) ??
        null;
      return (row ? { id: row.id } : null) as T | null;
    }

    if (normalized.startsWith("select 1 as one from bookings where imported_at")) {
      const [startIso, endIso] = this.values as [string, string];
      const row = [...this.db.bookings.values()].find(
        (item) => item.imported_at >= startIso && item.imported_at < endIso
      );
      return (row ? { one: 1 } : null) as T | null;
    }

    if (normalized.startsWith("select count(*) as failed_count")) {
      const [sinceIso] = this.values as [string];
      const rows = this.db.notificationLogs.filter(
        (item) => item.status === "failed" && item.sent_at >= sinceIso
      );
      const latest = rows.map((item) => item.sent_at).sort().at(-1) ?? null;
      return { failed_count: rows.length, latest_failed_at: latest } as T;
    }

    if (normalized.startsWith("select error from notification_log")) {
      const [sentAt] = this.values as [string];
      const row = this.db.notificationLogs
        .filter((item) => item.status === "failed" && item.sent_at === sentAt)
        .sort(compareNotificationRecencyDesc)[0];
      return (row ? { error: row.error ?? null } : null) as T | null;
    }

    throw new Error(`Unsupported SQL first: ${this.sql}`);
  }

  async all<T>(): Promise<D1Result<T>> {
    const normalized = normalizeSql(this.sql);

    if (normalized.startsWith("select * from bookings where checkin_date")) {
      const checkinDate = String(this.values[0]);
      return d1Result(
        [...this.db.bookings.values()]
          .filter((row) => row.checkin_date === checkinDate)
          .sort((a, b) => a.order_no.localeCompare(b.order_no)) as T[]
      );
    }

    if (normalized.startsWith("select * from bookings order by checkin_date")) {
      return d1Result(
        [...this.db.bookings.values()].sort(
          (a, b) =>
            (a.checkin_date ?? "").localeCompare(b.checkin_date ?? "") || a.order_no.localeCompare(b.order_no)
        ) as T[]
      );
    }

    if (normalized.startsWith("select * from notification_log where sent_at")) {
      const [startIso, endIso] = this.values as [string, string];
      return d1Result(
        this.db.notificationLogs
          .filter((row) => row.sent_at >= startIso && row.sent_at < endIso)
          .sort((a, b) => b.sent_at.localeCompare(a.sent_at) || a.kind.localeCompare(b.kind) || a.order_no.localeCompare(b.order_no)) as T[]
      );
    }

    if (normalized.startsWith("select status, sent_at, error from notification_log")) {
      const [recoveredAt, excludeOrderNo, excludeKind, excludeTarget] = this.values as [
        string,
        string | undefined,
        string | undefined,
        string | undefined
      ];
      return d1Result(
        this.db.notificationLogs
          .filter((row) => row.kind !== "notification_failure_digest" && row.sent_at <= recoveredAt)
          .filter((row) => row.status === "sent" || row.status === "failed")
          .filter(
            (row) =>
              !excludeOrderNo ||
              row.order_no !== excludeOrderNo ||
              row.kind !== excludeKind ||
              row.target !== excludeTarget
          )
          .sort(compareNotificationRecencyDesc) as T[]
      );
    }

    throw new Error(`Unsupported SQL all: ${this.sql}`);
  }
}

function pushTexts(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter((call) => String(call[0]).endsWith("/push"))
    .map((call) => {
      const payload = JSON.parse(String((call[1] as RequestInit).body)) as { messages: Array<{ text: string }> };
      return payload.messages[0].text;
    });
}

function replyTexts(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter((call) => String(call[0]).endsWith("/reply"))
    .map((call) => {
      const payload = JSON.parse(String((call[1] as RequestInit).body)) as { messages: Array<{ text: string }> };
      return payload.messages[0].text;
    });
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function compareNotificationRecencyDesc(a: NotificationLogRow, b: NotificationLogRow): number {
  return (
    (b.updated_at ?? b.sent_at).localeCompare(a.updated_at ?? a.sent_at) ||
    b.sent_at.localeCompare(a.sent_at) ||
    b.order_no.localeCompare(a.order_no) ||
    b.kind.localeCompare(a.kind) ||
    b.target.localeCompare(a.target)
  );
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
