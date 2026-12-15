import type { StoredBooking } from "./bookings";
import { CleaningTemplateError } from "./cleaningTemplates";
import {
  CleaningDispatchInputError,
  createOrUpdateCleaningDispatchDraft,
  findSentCleaningDispatchForOrder,
  markCleaningDispatchSent,
  resolveDispatchBuilding,
  type CleaningDispatchRow
} from "./cleaningDispatches";
import type { Env } from "./config";
import { textMessage } from "./line/client";
import type { LineMessageEvent } from "./line/router";
import {
  hasNotificationLog,
  recordNotificationNotConfigured,
  sendReliableNotificationPush,
  taipeiDateString
} from "./notifications";

export const AUTO_DISPATCH_CRON = "0 0 * * *";

export type AutoDispatchManagerDigestStatus =
  | "sent"
  | "not_configured"
  | "not_needed"
  | "failed"
  | "already_sent";

export interface AutoDispatchJobSummary {
  job: "auto_dispatch";
  date: string;
  createdDrafts: number;
  updatedDrafts: number;
  sent: number;
  draftOnly: number;
  skippedAlreadySent: number;
  pushFailed: string[];
  missingMeals: string[];
  unknownBuilding: string[];
  invalidDispatchDate: string[];
  groupStatus: "connected" | "not_configured" | "not_connected";
  managerDigest: AutoDispatchManagerDigestStatus;
}

export interface AutoDispatchTextTriggerResult {
  handled: true;
  kind: "checkout_auto_dispatch";
  summary: AutoDispatchJobSummary;
}

const checkoutKeywordPattern = /退房|checkout/i;

export async function runAutoDispatchJob(env: Env, now = new Date()): Promise<AutoDispatchJobSummary | null> {
  if (!env.DB) {
    console.error("auto_dispatch.scheduled.skipped", {
      reason: "database_not_configured"
    });
    return null;
  }

  const date = taipeiDateString(now);
  const nowIso = now.toISOString();
  const groupStatus = await getCleaningGroupStatus(env.DB, env.CLEANING_GROUP_TARGET);
  if (groupStatus === "not_configured") {
    await recordNotificationNotConfigured(env.DB, {
      kind: "cleaning_dispatch",
      error: "CLEANING_GROUP_TARGET_not_configured",
      sentAt: nowIso,
      payloadPreview: `auto dispatch cleaning group skipped: ${date}`
    });
  }
  const summary = createAutoDispatchSummary(date, groupStatus);

  const bookings = await listBookingsByCheckoutDate(env.DB, date);
  for (const booking of bookings) {
    await handleBooking(env, booking, summary, nowIso);
  }

  await finalizeAutoDispatchSummary(env.DB, env, summary, nowIso);

  return summary;
}

export async function tryAutoDispatchCheckoutFromUserText(
  event: LineMessageEvent,
  env: Env,
  now = new Date()
): Promise<AutoDispatchTextTriggerResult | null> {
  if (event.source?.type !== "user" || !env.DB || event.message.type !== "text" || !("text" in event.message)) {
    return null;
  }

  if (!checkoutKeywordPattern.test(event.message.text)) {
    return null;
  }

  const lineUserId = event.source.userId?.trim();
  if (!lineUserId) {
    return null;
  }

  const date = taipeiDateString(now);
  const bookings = await listBookingsByLineUserCheckoutDate(env.DB, lineUserId, date);
  if (bookings.length === 0) {
    return null;
  }

  const nowIso = now.toISOString();
  const groupStatus = await getCleaningGroupStatus(env.DB, env.CLEANING_GROUP_TARGET);
  if (groupStatus === "not_configured") {
    await recordNotificationNotConfigured(env.DB, {
      kind: "cleaning_dispatch",
      error: "CLEANING_GROUP_TARGET_not_configured",
      sentAt: nowIso,
      payloadPreview: `checkout auto dispatch cleaning group skipped: ${date}`
    });
  }
  const summary = createAutoDispatchSummary(date, groupStatus);
  for (const booking of bookings) {
    await handleBooking(env, booking, summary, nowIso);
  }

  await finalizeAutoDispatchSummary(env.DB, env, summary, nowIso);

  return {
    handled: true,
    kind: "checkout_auto_dispatch",
    summary
  };
}

function createAutoDispatchSummary(
  date: string,
  groupStatus: AutoDispatchJobSummary["groupStatus"]
): AutoDispatchJobSummary {
  return {
    job: "auto_dispatch",
    date,
    createdDrafts: 0,
    updatedDrafts: 0,
    sent: 0,
    draftOnly: 0,
    skippedAlreadySent: 0,
    pushFailed: [],
    missingMeals: [],
    unknownBuilding: [],
    invalidDispatchDate: [],
    groupStatus,
    managerDigest: "not_needed"
  };
}

async function finalizeAutoDispatchSummary(
  db: D1Database,
  env: Env,
  summary: AutoDispatchJobSummary,
  nowIso: string
): Promise<void> {
  summary.missingMeals = uniqueSorted(summary.missingMeals);
  summary.unknownBuilding = uniqueSorted(summary.unknownBuilding);
  summary.invalidDispatchDate = uniqueSorted(summary.invalidDispatchDate);
  summary.pushFailed = uniqueSorted(summary.pushFailed);
  summary.managerDigest = await sendAutoDispatchManagerDigestIfNeeded(db, env, summary, nowIso);
}

async function handleBooking(
  env: Env,
  booking: StoredBooking,
  summary: AutoDispatchJobSummary,
  nowIso: string
): Promise<void> {
  if (!env.DB) {
    return;
  }

  if (booking.has_bbq === null || booking.has_bbq === undefined || booking.has_breakfast === null || booking.has_breakfast === undefined) {
    summary.missingMeals.push(booking.order_no);
    return;
  }

  let building: string;
  try {
    building = resolveDispatchBuilding(null, booking);
  } catch (error) {
    if (error instanceof CleaningTemplateError && error.code === "unknown_building") {
      summary.unknownBuilding.push(booking.order_no);
      return;
    }
    throw error;
  }

  const sentDispatch = await findSentCleaningDispatchForOrder(env.DB, booking.order_no, building);
  if (sentDispatch) {
    summary.skippedAlreadySent += 1;
    return;
  }

  let dispatch: CleaningDispatchRow;
  try {
    const result = await createOrUpdateCleaningDispatchDraft(
      env.DB,
      booking,
      {
        orderNo: booking.order_no,
        building,
        hasBbq: booking.has_bbq === 1,
        hasBreakfast: booking.has_breakfast === 1,
        dispatchDate: booking.checkout_date
      },
      nowIso
    );
    dispatch = result.dispatch;
    if (result.created) {
      summary.createdDrafts += 1;
    } else {
      summary.updatedDrafts += 1;
    }
  } catch (error) {
    if (
      (error instanceof CleaningTemplateError && error.code === "invalid_dispatch_date") ||
      error instanceof CleaningDispatchInputError
    ) {
      summary.invalidDispatchDate.push(booking.order_no);
      return;
    }
    throw error;
  }

  if (summary.groupStatus !== "connected") {
    summary.draftOnly += 1;
    return;
  }

  const cleaningTarget = env.CLEANING_GROUP_TARGET?.trim();
  if (!cleaningTarget) {
    summary.draftOnly += 1;
    return;
  }

  const sent = await pushCleaningDispatch(env, dispatch, nowIso, cleaningTarget);
  if (sent) {
    summary.sent += 1;
  } else {
    summary.pushFailed.push(booking.order_no);
  }
}

async function pushCleaningDispatch(env: Env, dispatch: CleaningDispatchRow, sentAt: string, target: string): Promise<boolean> {
  if (!env.DB) {
    return false;
  }

  try {
    const result = await sendReliableNotificationPush(env.DB, env, {
      orderNo: dispatch.order_no,
      kind: "cleaning_dispatch",
      target,
      messages: [textMessage(dispatch.message_text)],
      sentAt,
      payloadPreview: preview(dispatch.message_text)
    });
    if (result.status !== "sent") {
      console.error("auto_dispatch.cleaning_push.failed", {
        id: dispatch.id,
        orderNo: dispatch.order_no,
        error: result.error
      });
      return false;
    }
  } catch (error) {
    console.error("auto_dispatch.cleaning_push.failed", {
      id: dispatch.id,
      orderNo: dispatch.order_no,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return false;
  }

  await markCleaningDispatchSent(env.DB, dispatch.id, sentAt);
  return true;
}

async function listBookingsByCheckoutDate(db: D1Database, checkoutDate: string): Promise<StoredBooking[]> {
  const result = await db
    .prepare("SELECT * FROM bookings WHERE checkout_date = ? ORDER BY order_no ASC")
    .bind(checkoutDate)
    .all<StoredBooking>();
  return result.results ?? [];
}

async function listBookingsByLineUserCheckoutDate(
  db: D1Database,
  lineUserId: string,
  checkoutDate: string
): Promise<StoredBooking[]> {
  const result = await db
    .prepare(
      `SELECT * FROM bookings
       WHERE line_user_id = ? AND checkout_date = ?
       ORDER BY order_no ASC`
    )
    .bind(lineUserId, checkoutDate)
    .all<StoredBooking>();
  return result.results ?? [];
}

async function getCleaningGroupStatus(
  db: D1Database,
  target: string | undefined
): Promise<AutoDispatchJobSummary["groupStatus"]> {
  if (!target?.trim()) {
    return "not_configured";
  }

  const row = await db
    .prepare("SELECT group_id FROM line_groups WHERE group_id = ? AND left_at IS NULL LIMIT 1")
    .bind(target)
    .first<{ group_id: string }>();
  return row ? "connected" : "not_connected";
}

async function sendAutoDispatchManagerDigestIfNeeded(
  db: D1Database,
  env: Env,
  summary: AutoDispatchJobSummary,
  sentAt: string
): Promise<AutoDispatchManagerDigestStatus> {
  if (
    summary.missingMeals.length === 0 &&
    summary.unknownBuilding.length === 0 &&
    summary.invalidDispatchDate.length === 0 &&
    summary.pushFailed.length === 0
  ) {
    return "not_needed";
  }

  if (!env.MANAGER_NOTIFY_TARGET) {
    console.warn("auto_dispatch.manager_digest.skipped", {
      date: summary.date,
      reason: "MANAGER_NOTIFY_TARGET_not_configured",
      missingMeals: summary.missingMeals,
      unknownBuilding: summary.unknownBuilding,
      invalidDispatchDate: summary.invalidDispatchDate,
      pushFailed: summary.pushFailed
    });
    await recordNotificationNotConfigured(db, {
      kind: "auto_dispatch_digest",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt,
      payloadPreview: preview(
        `auto dispatch digest skipped: ${summary.date}; missingMeals=${summary.missingMeals.length}; unknownBuilding=${summary.unknownBuilding.length}; invalidDispatchDate=${summary.invalidDispatchDate.length}; pushFailed=${summary.pushFailed.length}`
      )
    });
    return "not_configured";
  }

  const orderNo = `auto_dispatch_digest:${summary.date}`;
  const kind = "auto_dispatch_digest";
  if (await hasNotificationLog(db, orderNo, kind, env.MANAGER_NOTIFY_TARGET)) {
    return "already_sent";
  }

  const messageText = buildAutoDispatchManagerDigest(summary);
  try {
    const result = await sendReliableNotificationPush(db, env, {
      orderNo,
      kind,
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      sentAt,
      payloadPreview: preview(messageText)
    });
    if (result.status !== "sent") {
      console.error("auto_dispatch.manager_digest.failed", {
        date: summary.date,
        error: result.error
      });
      return "failed";
    }
  } catch (error) {
    console.error("auto_dispatch.manager_digest.failed", {
      date: summary.date,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return "failed";
  }

  return "sent";
}

function buildAutoDispatchManagerDigest(summary: AutoDispatchJobSummary): string {
  const lines = [
    "R11a 自動派工摘要",
    `日期：${summary.date}`,
    `草稿：新增 ${summary.createdDrafts}，更新 ${summary.updatedDrafts}`,
    `推群：${summary.sent}，只留草稿：${summary.draftOnly}，已 sent 跳過：${summary.skippedAlreadySent}`,
    `群組狀態：${summary.groupStatus}`
  ];

  appendIssueLines(lines, "餐食缺資料，已跳過", summary.missingMeals);
  appendIssueLines(lines, "館別對不到，已跳過", summary.unknownBuilding);
  appendIssueLines(lines, "派工日期無效，已跳過", summary.invalidDispatchDate);
  appendIssueLines(lines, "推群失敗，保留草稿", summary.pushFailed);

  return lines.join("\n");
}

function appendIssueLines(lines: string[], title: string, orderNos: string[]): void {
  if (orderNos.length === 0) {
    return;
  }

  lines.push(title);
  for (const orderNo of orderNos) {
    lines.push(`- ${orderNo}`);
  }
}

function preview(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}
