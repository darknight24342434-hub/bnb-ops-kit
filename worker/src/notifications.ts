import type { StoredBooking } from "./bookings";
import type { Env } from "./config";
import { d1Changes } from "./line/sendClaim";
import { push, textMessage, type LineOutboundMessage } from "./line/client";
import type { LineMessageEvent } from "./line/router";
import { sendCustomerPush, sendCustomerReply } from "./replyAuthority";

export const DAILY_NOTIFICATION_CRON = "0 2 * * *";
export const DOOR_CODE_NOTIFICATION_CRON = "0 6 * * *";

export type NotificationKind =
  | "deposit_reminder"
  | "payment_reminder"
  | "checkin_info"
  | "door_code"
  | "manager_digest"
  | "import_reminder"
  | "auto_dispatch_digest"
  | "draft_inquiry"
  | "draft_inquiry_overdue"
  | "cleaning_dispatch"
  | "checkin_request"
  | "owner_submission"
  | "payment_event"
  | "pending_inbox_backlog"
  | "bridge_reply_claim_stuck"
  | "there_fallback"
  | "manager_manual"
  | "notification_failure_digest";
export type NotificationDeliveryStatus = "sent" | "failed" | "retrying" | "skipped";
export type NotificationJobName = "daily" | "door_code";
export type ReminderPushStatus = "sent" | "not_configured" | "not_needed" | "failed" | "already_sent";

export interface NotificationLogRow {
  id: string;
  order_no: string;
  kind: NotificationKind;
  target: string;
  sent_at: string;
  updated_at: string;
  payload_preview: string | null;
  status: NotificationDeliveryStatus;
  error: string | null;
}

export interface NotificationFailureSummary {
  window_minutes: number;
  failed_count: number;
  latest_error: string | null;
  latest_failed_at: string | null;
}

interface NotificationRecoverySummary {
  failed_count: number;
  first_failed_at: string;
  latest_failed_at: string;
  latest_error: string | null;
  outage_minutes: number;
}

type RecoveryCandidateStatus = Extract<NotificationDeliveryStatus, "sent" | "failed">;

export interface ReliableNotificationResult {
  status: "sent" | "already_sent" | "failed" | "skipped";
  pushStatus: number | null;
  attempts: number;
  error: string | null;
}

export interface NotificationJobSummary {
  job: NotificationJobName;
  date: string;
  sent: number;
  skippedAlreadySent: number;
  pushFailed: number;
  missingLineUser: string[];
  missingDoorCode: string[];
  managerDigest: "sent" | "not_configured" | "not_needed" | "failed" | "already_sent";
  importReminder: ReminderPushStatus;
}

interface SendResult {
  status: "sent" | "already_sent" | "failed" | "skipped";
}

const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const failureDigestWindowMinutes = 60;

const orderNoPattern = /(?:^|[^A-Za-z0-9])(OBE\d{17})(?=$|[^A-Za-z0-9])/i;

export function extractOrderNo(text: string): string | null {
  const match = orderNoPattern.exec(text.trim());
  return match ? match[1].toUpperCase() : null;
}

export async function sendManagerTestPush(env: Env): Promise<
  | { ok: true; push_status: number }
  | { ok: false; error: "manager_target_not_configured" | "test_push_failed" }
> {
  if (!env.MANAGER_NOTIFY_TARGET) {
    if (env.DB) {
      await recordNotificationNotConfigured(env.DB, {
        kind: "manager_manual",
        error: "MANAGER_NOTIFY_TARGET_not_configured",
        payloadPreview: "manager test push skipped: MANAGER_NOTIFY_TARGET_not_configured"
      });
    }
    return { ok: false, error: "manager_target_not_configured" };
  }

  try {
    const response = await push(env, env.MANAGER_NOTIFY_TARGET, [textMessage(buildManagerTestPushMessage())]);
    return { ok: true, push_status: response.status };
  } catch (error) {
    console.error("notification.test_push.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return { ok: false, error: "test_push_failed" };
  }
}

export async function recordNotificationNotConfigured(
  db: D1Database,
  args: {
    kind: NotificationKind;
    error: string;
    sentAt?: string;
    payloadPreview?: string;
    scopeId?: string;
    target?: string;
  }
): Promise<boolean> {
  // Time-window dedupe is for polling or repeatedly triggered events. Discrete events that happen once per entity,
  // such as one guest's payment screenshot, must pass scopeId so one guest cannot suppress another guest's failure.
  // INSERT OR IGNORE also returns false for non-unique constraint rejections, so callers must not treat false as only
  // "already logged in this window".
  try {
    const sentAt = args.sentAt ?? new Date().toISOString();
    const updatedAt = new Date().toISOString();
    const windowKey = sentAt.slice(0, 13);
    const dedupeKey = args.scopeId?.trim() || windowKey;
    const orderNo = `skipped:${args.kind}:${args.error}:${dedupeKey}`;
    const target = args.target?.trim() || args.error;
    const result = await db
      .prepare(
        `INSERT OR IGNORE INTO notification_log (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        orderNo,
        args.kind,
        target,
        sentAt,
        updatedAt,
        args.payloadPreview ?? args.error,
        "skipped",
        args.error
      )
      .run();
    return result.meta?.changes !== 0;
  } catch (error) {
    console.warn("notification.not_configured_log.skipped", {
      kind: args.kind,
      error: args.error,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return false;
  }
}

export async function tryBindOrderNoFromUserText(
  event: LineMessageEvent,
  env: Env
): Promise<{ handled: true; kind: string } | null> {
  if (event.source?.type !== "user" || !env.DB || event.message.type !== "text" || !("text" in event.message)) {
    return null;
  }

  const orderNo = extractOrderNo(event.message.text);
  if (!orderNo) {
    return null;
  }

  const lineUserId = event.source.userId;
  if (!lineUserId) {
    return null;
  }

  const booking = await findBookingByOrderNo(env.DB, orderNo);
  if (!booking) {
    await safeReply(env, env.DB, lineUserId, event.replyToken, `查無訂單 ${orderNo}，請確認訂單編號後再傳一次。`, event.message.text);
    return { handled: true, kind: "booking_line_not_found" };
  }

  if (booking.line_user_id && booking.line_user_id !== lineUserId) {
    await safeReply(env, env.DB, lineUserId, event.replyToken, "此訂單已綁定其他 LINE，請聯繫管家協助。", event.message.text);
    return { handled: true, kind: "booking_line_bound_to_other" };
  }

  await bindBookingLineUser(env.DB, orderNo, lineUserId);
  await safeReply(env, env.DB, lineUserId, event.replyToken, `已為您綁定訂單 ${orderNo}`, event.message.text);
  return { handled: true, kind: "booking_line_bound" };
}

export async function findBookingByOrderNo(db: D1Database, orderNo: string): Promise<StoredBooking | null> {
  const row = await db.prepare("SELECT * FROM bookings WHERE order_no = ?").bind(orderNo).first<StoredBooking>();
  return row ?? null;
}

export async function bindBookingLineUser(
  db: D1Database,
  orderNo: string,
  lineUserId: string,
  nowIso = new Date().toISOString()
): Promise<StoredBooking | null> {
  const existing = await findBookingByOrderNo(db, orderNo);
  if (!existing) {
    return null;
  }

  await db.prepare("UPDATE bookings SET line_user_id = ? WHERE order_no = ?").bind(lineUserId, orderNo).run();
  console.info("booking.line_user_id.bound", {
    orderNo,
    previousLineUserId: existing.line_user_id,
    lineUserId,
    boundAt: nowIso
  });

  return findBookingByOrderNo(db, orderNo);
}

export async function setBookingDoorCode(
  db: D1Database,
  orderNo: string,
  doorCode: string | null
): Promise<StoredBooking | null> {
  const existing = await findBookingByOrderNo(db, orderNo);
  if (!existing) {
    return null;
  }

  await db.prepare("UPDATE bookings SET door_code = ? WHERE order_no = ?").bind(doorCode, orderNo).run();

  if ((existing.door_code ?? null) !== doorCode) {
    await db.prepare("DELETE FROM notification_log WHERE order_no = ? AND kind = 'door_code'").bind(orderNo).run();
  }

  return findBookingByOrderNo(db, orderNo);
}

export async function listNotificationLog(db: D1Database, date: string): Promise<NotificationLogRow[]> {
  const range = taipeiDateUtcRange(date);
  const result = await db
    .prepare(
      `SELECT * FROM notification_log
       WHERE sent_at >= ? AND sent_at < ?
       ORDER BY sent_at DESC, kind ASC, order_no ASC`
    )
    .bind(range.startIso, range.endIso)
    .all<NotificationLogRow>();
  return result.results ?? [];
}

export async function getNotificationFailureSummary(
  db: D1Database,
  now = new Date(),
  windowMinutes = failureDigestWindowMinutes
): Promise<NotificationFailureSummary> {
  const sinceIso = new Date(now.getTime() - windowMinutes * 60 * 1000).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS failed_count,
              MAX(sent_at) AS latest_failed_at
       FROM notification_log
       WHERE status = 'failed' AND sent_at >= ?`
    )
    .bind(sinceIso)
    .first<{ failed_count: number; latest_failed_at: string | null }>();
  const latest = row?.latest_failed_at
    ? await db
        .prepare(
          `SELECT error
           FROM notification_log
           WHERE status = 'failed' AND sent_at = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`
        )
        .bind(row.latest_failed_at)
        .first<{ error: string | null }>()
    : null;
  return {
    window_minutes: windowMinutes,
    failed_count: Number(row?.failed_count ?? 0),
    latest_error: latest?.error ?? null,
    latest_failed_at: row?.latest_failed_at ?? null
  };
}

export async function sendReliableNotificationPush(
  db: D1Database,
  env: Env,
  args: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
    messages: LineOutboundMessage[];
    sentAt?: string;
    payloadPreview: string;
    enforceReplyAuthority?: boolean;
    draftKind?: string;
    dedupeSent?: boolean;
    suppressFailureDigest?: boolean;
  }
): Promise<ReliableNotificationResult> {
  const sentAt = args.sentAt ?? new Date().toISOString();
  const claim = await claimNotificationSend(db, {
    orderNo: args.orderNo,
    kind: args.kind,
    target: args.target,
    sentAt,
    payloadPreview: args.payloadPreview,
    dedupeSent: args.dedupeSent !== false
  });
  if (claim.status === "already_sent") {
    return { status: "already_sent", pushStatus: null, attempts: 0, error: null };
  }
  if (claim.status === "not_claimed") {
    return { status: "skipped", pushStatus: null, attempts: 0, error: claim.error };
  }

  const delays = notificationRetryDelays(env);
  let attempts = 0;
  let lastError: string | null = null;
  let lastStatus: number | null = null;

  for (let index = 0; index <= delays.length; index += 1) {
    attempts += 1;
    try {
      const result = args.enforceReplyAuthority
        ? await sendCustomerPush(env, db, {
            conversationId: args.target,
            messages: args.messages,
            draftKind: args.draftKind ?? `notification:${args.kind}`,
            recordSentDraft: false
          })
        : { sent: true as const, lineStatus: (await push(env, args.target, args.messages)).status };

      if (!result.sent && "failed" in result) {
        await upsertNotificationLog(db, {
          ...args,
          sentAt,
          status: "failed",
          error: result.error
        });
        return { status: "failed", pushStatus: result.lineStatus, attempts, error: result.error };
      }

      if (!result.sent) {
        lastError = "reply_authority_blocked";
        // 與其要求每個讀者記得一條規矩，不如讓資料自己說實話：
        // reply authority closed means the send was intentionally skipped, not a broken notification channel.
        await upsertNotificationLog(db, {
          ...args,
          sentAt,
          status: "skipped",
          error: lastError
        });
        return { status: "skipped", pushStatus: null, attempts, error: lastError };
      }

      lastStatus = result.lineStatus;
      if (lastStatus >= 200 && lastStatus < 300) {
        if (!args.suppressFailureDigest) {
          await sendNotificationFailureDigestIfNeeded(db, env, sentAt, {
            orderNo: args.orderNo,
            kind: args.kind,
            target: args.target
          }).catch((error) => {
            if (!isUnsupportedSqlFromUnitFake(error)) {
              console.warn("notification.failure_digest.skipped", {
                message: error instanceof Error ? error.message : "unknown error"
              });
            }
          });
        }
        await upsertNotificationLog(db, {
          ...args,
          sentAt,
          status: "sent",
          error: null
        });
        return { status: "sent", pushStatus: lastStatus, attempts, error: null };
      }

      lastError = `line_push_${lastStatus}`;
    } catch (error) {
      lastError = normalizeNotificationError(error);
      lastStatus = parseLineStatus(lastError);
    }

    const retryable = lastStatus !== null && retryableStatuses.has(lastStatus);
    if (!retryable || index === delays.length) {
      await upsertNotificationLog(db, {
        ...args,
        sentAt,
        status: "failed",
        error: lastError
      });
      return { status: "failed", pushStatus: lastStatus, attempts, error: lastError };
    }

    await upsertNotificationLog(db, {
      ...args,
      sentAt,
      status: "retrying",
      error: lastError
    });
    await sleep(delays[index]);
  }

  await upsertNotificationLog(db, {
    ...args,
    sentAt,
    status: "failed",
    error: lastError ?? "unknown_error"
  });
  return { status: "failed", pushStatus: lastStatus, attempts, error: lastError ?? "unknown_error" };
}

export async function handleScheduledNotification(
  cron: string,
  env: Env,
  now = new Date()
): Promise<NotificationJobSummary | null> {
  if (!env.DB) {
    console.error("notification.scheduled.skipped", {
      cron,
      reason: "database_not_configured"
    });
    return null;
  }

  if (cron === DAILY_NOTIFICATION_CRON) {
    return runDailyNotificationJob(env.DB, env, now);
  }

  if (cron === DOOR_CODE_NOTIFICATION_CRON) {
    return runDoorCodeNotificationJob(env.DB, env, now);
  }

  console.warn("notification.scheduled.ignored", { cron });
  return null;
}

export async function runDailyNotificationJob(
  db: D1Database,
  env: Env,
  now = new Date()
): Promise<NotificationJobSummary> {
  const today = taipeiDateString(now);
  const nowIso = now.toISOString();
  const summary: NotificationJobSummary = {
    job: "daily",
    date: today,
    sent: 0,
    skippedAlreadySent: 0,
    pushFailed: 0,
    missingLineUser: [],
    missingDoorCode: [],
    managerDigest: "not_needed",
    importReminder: "not_needed"
  };

  for (const checkinDate of taipeiDateWindow(now, 0, 3)) {
    const paymentReminderBookings = await listBookingsByCheckinDate(db, checkinDate);
    for (const booking of paymentReminderBookings) {
      if (!booking.line_user_id) {
        summary.missingLineUser.push(booking.order_no);
        continue;
      }

      const result = await sendLoggedNotification(db, env, {
        orderNo: booking.order_no,
        kind: "payment_reminder",
        target: booking.line_user_id,
        messageText: buildPaymentReminderMessage(booking),
        sentAt: nowIso,
        enforceReplyAuthority: true
      });
      recordSendResult(summary, result);
    }
  }

  const checkinBookings = await listBookingsByCheckinDate(db, today);
  for (const booking of checkinBookings) {
    if (!booking.line_user_id) {
      summary.missingLineUser.push(booking.order_no);
      continue;
    }

      const result = await sendLoggedNotification(db, env, {
        orderNo: booking.order_no,
        kind: "checkin_info",
        target: booking.line_user_id,
        messageText: buildCheckinInfoMessage(booking),
        sentAt: nowIso,
        enforceReplyAuthority: true
      });
    recordSendResult(summary, result);
  }

  summary.missingLineUser = uniqueSorted(summary.missingLineUser);
  summary.managerDigest = await sendManagerDigestIfNeeded(db, env, {
    job: "daily",
    date: today,
    missingLineUser: summary.missingLineUser,
    missingDoorCode: [],
    sentAt: nowIso
  });
  summary.importReminder = await sendImportReminderIfNeeded(db, env, {
    date: today,
    sentAt: nowIso
  });

  return summary;
}

export async function runDoorCodeNotificationJob(
  db: D1Database,
  env: Env,
  now = new Date()
): Promise<NotificationJobSummary> {
  const today = taipeiDateString(now);
  const nowIso = now.toISOString();
  const summary: NotificationJobSummary = {
    job: "door_code",
    date: today,
    sent: 0,
    skippedAlreadySent: 0,
    pushFailed: 0,
    missingLineUser: [],
    missingDoorCode: [],
    managerDigest: "not_needed",
    importReminder: "not_needed"
  };

  const bookings = await listBookingsByCheckinDate(db, today);
  for (const booking of bookings) {
    if (!booking.line_user_id) {
      summary.missingLineUser.push(booking.order_no);
      continue;
    }

    if (!booking.door_code?.trim()) {
      summary.missingDoorCode.push(booking.order_no);
      continue;
    }

    const result = await sendLoggedNotification(db, env, {
      orderNo: booking.order_no,
      kind: "door_code",
      target: booking.line_user_id,
      messageText: buildDoorCodeMessage(booking),
      sentAt: nowIso,
      enforceReplyAuthority: true
    });
    recordSendResult(summary, result);
  }

  summary.missingLineUser = uniqueSorted(summary.missingLineUser);
  summary.missingDoorCode = uniqueSorted(summary.missingDoorCode);
  summary.managerDigest = await sendManagerDigestIfNeeded(db, env, {
    job: "door_code",
    date: today,
    missingLineUser: summary.missingLineUser,
    missingDoorCode: summary.missingDoorCode,
    sentAt: nowIso
  });

  return summary;
}

export function buildPaymentReminderMessage(booking: StoredBooking): string {
  return [
    "付款提醒：請確認訂金或尾款匯款狀態。",
    formatBookingInfo(booking),
    "押金 3000",
    "匯款帳號：000 00000000000",
    "完成匯款後，請直接回傳匯款截圖。"
  ].join("\n");
}

export function buildCheckinInfoMessage(booking: StoredBooking): string {
  return [
    "入住資訊提醒",
    formatBookingInfo(booking),
    `館別地址：${resolveBuildingAddress(booking)}`,
    "入住時間：當日下午 15:00 以後",
    "退房時間：隔日上午 11:00 以前",
    "管家電話：0900-000-000",
    "如需提早入住或延後退房，請先與管家確認。"
  ].join("\n");
}

export function buildDoorCodeMessage(booking: StoredBooking): string {
  return ["入住門鎖資訊", formatBookingInfo(booking), `門鎖密碼：${booking.door_code}`].join("\n");
}

function formatBookingInfo(booking: StoredBooking): string {
  const customerName = `${booking.customer_last_name ?? ""}${booking.customer_first_name ?? ""}`.trim();
  const amountUnpaid =
    typeof booking.amount_unpaid === "number" && Number.isFinite(booking.amount_unpaid) && booking.amount_unpaid > 0
      ? `未收金額：${formatMoney(booking.amount_unpaid)} 元`
      : "未收金額：請與管家確認";

  return [
    `訂單編號：${booking.order_no}`,
    `入住日期：${booking.checkin_date ?? "未設定"}`,
    `退房日期：${booking.checkout_date ?? "未設定"}`,
    `房型/館別：${booking.room_type_raw ?? booking.building ?? "未設定"}`,
    customerName ? `客人姓名：${customerName}` : "客人姓名：未設定",
    amountUnpaid
  ].join("\n");
}

function resolveBuildingAddress(booking: StoredBooking): string {
  const text = `${booking.building ?? ""} ${booking.room_type_raw ?? ""}`;
  if (text.includes("範例一館") || text.includes("一館") || text.includes("Villa A")) return "範例縣範例鄉範例路一段10號";
  if (text.includes("範例二館") || text.includes("二館") || text.includes("Villa B")) return "範例縣範例鄉範例路一段20號";
  if (text.includes("範例三館") || text.includes("三館") || text.includes("Villa C")) return "範例縣範例鄉範例路一段30號";
  if (text.includes("範例四館") || text.includes("四館") || text.includes("Villa D")) return "範例縣範例鄉範例路一段40號";
  return "未設定地址";
}
async function listBookingsByCheckinDate(db: D1Database, checkinDate: string): Promise<StoredBooking[]> {
  const result = await db
    .prepare("SELECT * FROM bookings WHERE checkin_date = ? ORDER BY order_no ASC")
    .bind(checkinDate)
    .all<StoredBooking>();
  return result.results ?? [];
}

async function sendLoggedNotification(
  db: D1Database,
  env: Env,
  args: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
    messageText: string;
    sentAt: string;
    enforceReplyAuthority?: boolean;
  }
): Promise<SendResult> {
  const existing = await findNotificationLog(db, args.orderNo, args.kind, args.target);
  if (existing?.status === "sent") {
    return { status: "already_sent" };
  }

  try {
    if (args.enforceReplyAuthority) {
      const result = await sendReliableNotificationPush(db, env, {
        orderNo: args.orderNo,
        kind: args.kind,
        target: args.target,
        messages: [textMessage(args.messageText)],
        sentAt: args.sentAt,
        payloadPreview: preview(args.messageText),
        enforceReplyAuthority: true,
        draftKind: `notification:${args.kind}`
      });
      return { status: result.status === "sent" ? "sent" : result.status === "skipped" ? "skipped" : "failed" };
    }

    const result = await sendReliableNotificationPush(db, env, {
      orderNo: args.orderNo,
      kind: args.kind,
      target: args.target,
      messages: [textMessage(args.messageText)],
      sentAt: args.sentAt,
      payloadPreview: preview(args.messageText)
    });
    return { status: result.status };
  } catch (error) {
    console.error("notification.push.failed", {
      orderNo: args.orderNo,
      kind: args.kind,
      target: args.target,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return { status: "failed" };
  }
}

async function insertNotificationLog(
  db: D1Database,
  args: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
    sentAt: string;
    payloadPreview: string;
    status?: NotificationDeliveryStatus;
    error?: string | null;
  }
): Promise<void> {
  await upsertNotificationLog(db, {
    orderNo: args.orderNo,
    kind: args.kind,
    target: args.target,
    sentAt: args.sentAt,
    payloadPreview: args.payloadPreview,
    status: args.status ?? "sent",
    error: args.error ?? null
  });
}

async function sendManagerDigestIfNeeded(
  db: D1Database,
  env: Env,
  args: {
    job: NotificationJobName;
    date: string;
    missingLineUser: string[];
    missingDoorCode: string[];
    sentAt: string;
  }
): Promise<NotificationJobSummary["managerDigest"]> {
  if (args.missingLineUser.length === 0 && args.missingDoorCode.length === 0) {
    return "not_needed";
  }

  if (!env.MANAGER_NOTIFY_TARGET) {
    console.warn("notification.manager_digest.skipped", {
      job: args.job,
      date: args.date,
      reason: "MANAGER_NOTIFY_TARGET_not_configured",
      missingLineUser: args.missingLineUser,
      missingDoorCode: args.missingDoorCode
    });
    await recordNotificationNotConfigured(db, {
      kind: "manager_digest",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: args.sentAt,
      payloadPreview: preview(
        `manager digest skipped: ${args.job} ${args.date}; missingLineUser=${args.missingLineUser.length}; missingDoorCode=${args.missingDoorCode.length}`
      )
    });
    return "not_configured";
  }

  const result = await sendLoggedNotification(db, env, {
    orderNo: `manager_digest:${args.job}:${args.date}`,
    kind: "manager_digest",
    target: env.MANAGER_NOTIFY_TARGET,
    messageText: buildManagerDigestMessage(args.job, args.date, args.missingLineUser, args.missingDoorCode),
    sentAt: args.sentAt
  });

  if (result.status === "sent") {
    return "sent";
  }
  if (result.status === "already_sent") {
    return "already_sent";
  }
  return "failed";
}

export async function sendImportReminderIfNeeded(
  db: D1Database,
  env: Env,
  args: {
    date: string;
    sentAt: string;
    orderNo?: string;
    messageText?: string;
  }
): Promise<ReminderPushStatus> {
  if (await hasAnyImportOnDate(db, args.date)) {
    return "not_needed";
  }

  if (!env.MANAGER_NOTIFY_TARGET) {
    console.warn("notification.import_reminder.skipped", {
      date: args.date,
      reason: "MANAGER_NOTIFY_TARGET_not_configured"
    });
    await recordNotificationNotConfigured(db, {
      kind: "import_reminder",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: args.sentAt,
      payloadPreview: preview(`import reminder skipped: ${args.date}`)
    });
    return "not_configured";
  }

  const result = await sendLoggedNotification(db, env, {
    orderNo: args.orderNo ?? `import_reminder:${args.date}`,
    kind: "import_reminder",
    target: env.MANAGER_NOTIFY_TARGET,
    messageText: args.messageText ?? buildImportReminderMessage(args.date),
    sentAt: args.sentAt
  });

  if (result.status === "sent") {
    return "sent";
  }
  if (result.status === "already_sent") {
    return "already_sent";
  }
  return "failed";
}

function buildManagerDigestMessage(
  job: NotificationJobName,
  date: string,
  missingLineUser: string[],
  missingDoorCode: string[]
): string {
  const lines = [`通知排程摘要`, `日期：${date}`, `Job：${job}`];
  if (missingLineUser.length > 0) lines.push(`缺 line_user_id：${missingLineUser.join(", ")}`);
  if (missingDoorCode.length > 0) lines.push(`缺 door_code：${missingDoorCode.join(", ")}`);
  return lines.join("\n");
}

function buildManagerTestPushMessage(): string {
  return "測試通知：管家通知測試成功";
}

function buildImportReminderMessage(date: string): string {
  return ["今日尚未匯入奧丁丁訂單", `日期：${date}`, "請確認 xlsx 匯入流程。"].join("\n");
}
async function hasAnyImportOnDate(db: D1Database, date: string): Promise<boolean> {
  const range = taipeiDateUtcRange(date);
  const row = await db
    .prepare(
      `SELECT 1 AS one FROM bookings
       WHERE imported_at >= ? AND imported_at < ?
       LIMIT 1`
    )
    .bind(range.startIso, range.endIso)
    .first<{ one: number }>();
  return Boolean(row);
}

// Deposit reminders are not list-gated; notification_log provides idempotency.
export async function sendDepositReminder(
  env: Env,
  booking: StoredBooking
): Promise<
  | { ok: true; push_status: number; already_sent: boolean }
  | { ok: false; error: "no_line_user" | "push_failed" }
> {
  const target = booking.line_user_id ?? "";
  if (!target) {
    return { ok: false, error: "no_line_user" };
  }
  if (env.DB && (await hasNotificationLog(env.DB, booking.order_no, "deposit_reminder", target))) {
    return { ok: true, push_status: 0, already_sent: true };
  }
  const checkin = booking.checkin_date ?? "";
  const mmdd = checkin.length >= 10 ? `${checkin.slice(5, 7)}/${checkin.slice(8, 10)}` : checkin;
  const text = `付款提醒：${mmdd} 入住訂單請確認訂金或尾款，完成匯款後請回傳截圖。`;
  try {
    const reliableResult = env.DB
      ? await sendReliableNotificationPush(env.DB, env, {
          orderNo: booking.order_no,
          kind: "deposit_reminder",
          target,
          messages: [textMessage(text)],
          sentAt: new Date().toISOString(),
          payloadPreview: text.slice(0, 80),
          enforceReplyAuthority: true,
          draftKind: "notification:deposit_reminder"
        })
      : null;
    if (reliableResult?.status === "already_sent") {
      return { ok: true, push_status: 0, already_sent: true };
    }
    if (reliableResult && reliableResult.status !== "sent") {
      return { ok: false, error: "push_failed" };
    }
    const pushStatus = reliableResult?.pushStatus ?? (await push(env, target, [textMessage(text)])).status;
    return { ok: true, push_status: pushStatus, already_sent: false };
  } catch (error) {
    console.error("notification.deposit_reminder.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return { ok: false, error: "push_failed" };
  }
}


export async function hasNotificationLog(
  db: D1Database,
  orderNo: string,
  kind: NotificationKind,
  target: string
): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM notification_log WHERE order_no = ? AND kind = ? AND target = ? AND status = 'sent' LIMIT 1")
    .bind(orderNo, kind, target)
    .first<{ id: string }>();
  return Boolean(row);
}

async function findNotificationLog(
  db: D1Database,
  orderNo: string,
  kind: NotificationKind,
  target: string
): Promise<{ id: string; status: NotificationDeliveryStatus } | null> {
  try {
    const row = await db
      .prepare("SELECT id, status FROM notification_log WHERE order_no = ? AND kind = ? AND target = ? LIMIT 1")
      .bind(orderNo, kind, target)
      .first<{ id: string; status: NotificationDeliveryStatus }>();
    return row ? { id: row.id, status: row.status ?? "sent" } : null;
  } catch (error) {
    if (!isUnsupportedSqlFromUnitFake(error)) {
      throw error;
    }
    try {
      return (await hasNotificationLog(db, orderNo, kind, target)) ? { id: "", status: "sent" } : null;
    } catch (fallbackError) {
      if (!isUnsupportedSqlFromUnitFake(fallbackError)) {
        throw fallbackError;
      }
      return null;
    }
  }
}

async function upsertNotificationLog(
  db: D1Database,
  args: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
    sentAt: string;
    payloadPreview: string;
    status: NotificationDeliveryStatus;
    error: string | null;
  }
): Promise<void> {
  const existing = await findNotificationLog(db, args.orderNo, args.kind, args.target);
  const updatedAt = new Date().toISOString();
  if (existing) {
    await db
      .prepare(
        `UPDATE notification_log
         SET sent_at = ?, updated_at = ?, payload_preview = ?, status = ?, error = ?
         WHERE id = ?`
      )
      .bind(args.sentAt, updatedAt, args.payloadPreview, args.status, args.error, existing.id)
      .run();
    return;
  }

  await db
    .prepare(
      `INSERT INTO notification_log (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(crypto.randomUUID(), args.orderNo, args.kind, args.target, args.sentAt, updatedAt, args.payloadPreview, args.status, args.error)
    .run();
}

async function claimNotificationSend(
  db: D1Database,
  args: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
    sentAt: string;
    payloadPreview: string;
    dedupeSent: boolean;
  }
): Promise<{ status: "claimed" } | { status: "already_sent" } | { status: "not_claimed"; error: string }> {
  const existing = await findNotificationLog(db, args.orderNo, args.kind, args.target);
  if (args.dedupeSent && existing?.status === "sent") {
    return { status: "already_sent" };
  }

  const updatedAt = new Date().toISOString();
  if (existing) {
    const result = await db
      .prepare(
        `UPDATE notification_log
         SET sent_at = ?, updated_at = ?, payload_preview = ?, status = 'retrying', error = ?
         WHERE id = ? AND status != 'sent' AND NOT (status = 'retrying' AND error = 'notification_send_claimed')`
      )
      .bind(args.sentAt, updatedAt, args.payloadPreview, "notification_send_claimed", existing.id)
      .run();
    const changes = d1Changes(result);
    if (changes === 1) {
      return { status: "claimed" };
    }
    console.warn("notification.claim.not_acquired", {
      orderNo: args.orderNo,
      kind: args.kind,
      target: args.target,
      changes: changes ?? "unknown"
    });
    return {
      status: "not_claimed",
      error: changes === null ? "notification_claim_changes_unknown" : "notification_claim_not_acquired"
    };
  }

  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO notification_log (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      args.orderNo,
      args.kind,
      args.target,
      args.sentAt,
      updatedAt,
      args.payloadPreview,
      "retrying",
      "notification_send_claimed"
    )
    .run();
  const changes = d1Changes(result);
  if (changes === 1) {
    return { status: "claimed" };
  }
  console.warn("notification.claim.not_acquired", {
    orderNo: args.orderNo,
    kind: args.kind,
    target: args.target,
    changes: changes ?? "unknown"
  });
  return {
    status: "not_claimed",
    error: changes === null ? "notification_claim_changes_unknown" : "notification_claim_not_acquired"
  };
}

function recordSendResult(summary: NotificationJobSummary, result: SendResult): void {
  if (result.status === "sent") {
    summary.sent += 1;
    return;
  }
  if (result.status === "already_sent") {
    summary.skippedAlreadySent += 1;
    return;
  }
  if (result.status === "skipped") {
    return;
  }
  summary.pushFailed += 1;
}

async function safeReply(
  env: Env,
  db: D1Database,
  lineUserId: string,
  replyToken: string | undefined,
  text: string,
  sourceText: string
): Promise<void> {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return;
  }

  try {
    await sendCustomerReply(env, db, {
      conversationId: lineUserId,
      replyToken,
      messages: [textMessage(text)],
      draftKind: "booking_bind_reply",
      sourceText
    });
  } catch (error) {
    console.error("booking.bind.reply.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
}

export function taipeiDateString(now = new Date(), addDays = 0): string {
  const taipeiMillis = now.getTime() + 8 * 60 * 60 * 1000;
  const taipeiDate = new Date(taipeiMillis);
  taipeiDate.setUTCDate(taipeiDate.getUTCDate() + addDays);
  return taipeiDate.toISOString().slice(0, 10);
}

function taipeiDateWindow(now: Date, startOffsetDays: number, endOffsetDays: number): string[] {
  const dates: string[] = [];
  for (let offset = startOffsetDays; offset <= endOffsetDays; offset += 1) {
    dates.push(taipeiDateString(now, offset));
  }
  return dates;
}

export function isIsoDateString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function taipeiDateUtcRange(date: string): { startIso: string; endIso: string } {
  const [year, month, day] = date.split("-").map(Number);
  const start = new Date(Date.UTC(year, month - 1, day) - 8 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return {
    startIso: start.toISOString(),
    endIso: end.toISOString()
  };
}

function formatMoney(value: number): string {
  return new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 0 }).format(value);
}

function preview(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

async function sendNotificationFailureDigestIfNeeded(
  db: D1Database,
  env: Env,
  sentAt: string,
  recoveredNotification?: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
  }
): Promise<void> {
  if (!env.MANAGER_NOTIFY_TARGET) {
    await recordNotificationNotConfigured(db, {
      kind: "notification_failure_digest",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt,
      payloadPreview: "notification failure digest skipped: MANAGER_NOTIFY_TARGET_not_configured"
    });
    return;
  }
  const summary = await getNotificationRecoverySummary(db, sentAt, recoveredNotification);
  if (!summary) {
    return;
  }
  const orderNo = `notification_failure_digest:${sentAt.slice(0, 13)}`;
  const messageText = [
    `通知管道已恢復，前段連續失敗 ${summary.failed_count} 則`,
    `影響期間：約 ${summary.outage_minutes} 分鐘（${summary.first_failed_at} 至 ${sentAt}）`,
    `最近失敗：${summary.latest_error ?? "unknown"} @ ${summary.latest_failed_at}`
  ].join("\n");
  await sendReliableNotificationPush(db, env, {
    orderNo,
    kind: "notification_failure_digest",
    target: env.MANAGER_NOTIFY_TARGET,
    messages: [textMessage(messageText)],
    sentAt,
    payloadPreview: preview(messageText),
    suppressFailureDigest: true
  });
}

async function getNotificationRecoverySummary(
  db: D1Database,
  recoveredAt: string,
  recoveredNotification?: {
    orderNo: string;
    kind: NotificationKind;
    target: string;
  }
): Promise<NotificationRecoverySummary | null> {
  const excludeCurrentSql = recoveredNotification
    ? "AND NOT (order_no = ? AND kind = ? AND target = ?)"
    : "";
  const values = recoveredNotification
    ? [recoveredAt, recoveredNotification.orderNo, recoveredNotification.kind, recoveredNotification.target]
    : [recoveredAt];
  const recent = await db
    .prepare(
      `SELECT status, sent_at, error
       FROM notification_log
       WHERE kind != 'notification_failure_digest'
         AND sent_at <= ?
         AND status IN ('sent', 'failed')
         ${excludeCurrentSql}
       ORDER BY updated_at DESC, sent_at DESC, order_no DESC, kind DESC, target DESC
       LIMIT 100`
    )
    .bind(...values)
    .all<{ status: RecoveryCandidateStatus; sent_at: string; error: string | null }>();
  const failures: Array<{ sent_at: string; error: string | null }> = [];
  for (const row of recent.results ?? []) {
    if (row.status === "sent") {
      break;
    }
    failures.push({ sent_at: row.sent_at, error: row.error ?? null });
  }
  if (failures.length < 3) {
    return null;
  }
  const latestFailure = failures[0];
  const firstFailure = failures[failures.length - 1];
  const outageMinutes = Math.max(
    0,
    Math.ceil((Date.parse(recoveredAt) - Date.parse(firstFailure.sent_at)) / 60000)
  );
  return {
    failed_count: failures.length,
    first_failed_at: firstFailure.sent_at,
    latest_failed_at: latestFailure.sent_at,
    latest_error: latestFailure.error,
    outage_minutes: outageMinutes
  };
}
function notificationRetryDelays(env: Env): number[] {
  if (env.NOTIFICATION_RETRY_DELAYS_MS) {
    return env.NOTIFICATION_RETRY_DELAYS_MS.split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isFinite(value) && value >= 0)
      .slice(0, 3);
  }
  return [1000, 5000, 25000];
}

function normalizeNotificationError(error: unknown): string {
  return error instanceof Error ? truncateError(error.message) : "unknown_error";
}

function parseLineStatus(error: string | null): number | null {
  const match = /^line_(?:push_)?(\d{3})$/.exec(error ?? "");
  return match ? Number(match[1]) : null;
}

function truncateError(value: string): string {
  return value.length > 300 ? `${value.slice(0, 300)}...` : value;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isUnsupportedSqlFromUnitFake(error: unknown): boolean {
  return error instanceof Error && (error.message.startsWith("Unsupported SQL") || error.message.includes(".all is not a function"));
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}
