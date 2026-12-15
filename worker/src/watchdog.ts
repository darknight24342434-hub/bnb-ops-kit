import type { Env } from "./config";
import type { DraftInquiryRow } from "./draftInquiries";
import { guestOnlyExclusionSql } from "./internalIdentities";
import { reply, textMessage } from "./line/client";
import type { LineMessageEvent } from "./line/router";
import { recordNotificationNotConfigured, sendReliableNotificationPush } from "./notifications";

export interface WatchdogScanSummary {
  scanned: number;
  overdue: number;
  notified: number;
  status: "sent" | "not_configured" | "not_needed" | "failed" | "database_not_configured";
}

const overdueKind = "draft_inquiry_overdue";
const overdueWindowMillis = 3 * 60 * 1000;
const maxLookbackMillis = 7 * 24 * 60 * 60 * 1000;

export async function runWatchdogScan(env: Env, now = new Date()): Promise<WatchdogScanSummary> {
  if (!env.DB) {
    return { scanned: 0, overdue: 0, notified: 0, status: "database_not_configured" };
  }

  const rows = await listOverduePendingDraftInquiries(env.DB, now);
  const overdue: DraftInquiryRow[] = [];
  for (const row of rows) {
    if (!(await hasOverdueNotificationLog(env.DB, row.id))) {
      overdue.push(row);
    }
  }

  if (overdue.length === 0) {
    return { scanned: rows.length, overdue: 0, notified: 0, status: "not_needed" };
  }

  if (!env.MANAGER_NOTIFY_TARGET) {
    console.warn("watchdog.scan.skipped", {
      reason: "MANAGER_NOTIFY_TARGET_not_configured",
      overdue: overdue.length
    });
    await recordNotificationNotConfigured(env.DB, {
      kind: overdueKind,
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: now.toISOString(),
      payloadPreview: preview(`watchdog overdue skipped: ${overdue.length}`)
    });
    return { scanned: rows.length, overdue: overdue.length, notified: 0, status: "not_configured" };
  }

  const sentAt = now.toISOString();
  const messageText = buildWatchdogOverdueMessage(overdue, now);
  try {
    const result = await sendReliableNotificationPush(env.DB, env, {
      orderNo: `draft_inquiry_overdue:${overdue[0].id}`,
      kind: overdueKind,
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      sentAt,
      payloadPreview: preview(messageText)
    });
    if (result.status !== "sent") {
      console.error("watchdog.push.failed", {
        error: result.error
      });
      return { scanned: rows.length, overdue: overdue.length, notified: 0, status: "failed" };
    }
  } catch (error) {
    console.error("watchdog.push.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return { scanned: rows.length, overdue: overdue.length, notified: 0, status: "failed" };
  }

  for (const row of overdue.slice(1)) {
    await insertOverdueNotificationLog(env.DB, {
      draftId: row.id,
      target: env.MANAGER_NOTIFY_TARGET,
      sentAt,
      payloadPreview: preview(messageText)
    });
  }

  return { scanned: rows.length, overdue: overdue.length, notified: overdue.length, status: "sent" };
}

export async function tryHandleWatchdogCommand(
  event: LineMessageEvent,
  env: Env
): Promise<{ handled: true; kind: "watchdog_command" } | null> {
  if (
    event.source?.type !== "user" ||
    !env.MANAGER_NOTIFY_TARGET ||
    event.source.userId !== env.MANAGER_NOTIFY_TARGET ||
    event.message.type !== "text" ||
    !("text" in event.message)
  ) {
    return null;
  }

  const text = event.message.text.trim();
  if (!/^銷單/.test(text)) {
    return null;
  }

  if (!env.DB) {
    await safeReply(env, event.replyToken, "資料庫未設定，無法銷單。");
    return { handled: true, kind: "watchdog_command" };
  }

  if (text === "銷單全部") {
    const pending = await listPendingDraftInquiries(env.DB);
    await markDraftInquiriesHandled(env.DB, pending.map((row) => row.id));
    await safeReply(env, event.replyToken, `已銷單 ${pending.length} 筆`);
    return { handled: true, kind: "watchdog_command" };
  }

  const codes = text
    .replace(/^銷單\s*/, "")
    .split(/[\s,，、]+/)
    .map((code) => code.trim())
    .filter(Boolean);

  if (codes.length === 0) {
    await safeReply(env, event.replyToken, "請輸入銷單代碼，例：銷單 abc12345 或 銷單全部");
    return { handled: true, kind: "watchdog_command" };
  }

  const pending = await listPendingDraftInquiries(env.DB);
  const idsToHandle = new Set<string>();
  const notes: string[] = [];

  for (const code of codes) {
    if (code.length < 4) {
      notes.push(`代碼 ${code} 太短，請至少 4 碼。`);
      continue;
    }

    const lowerCode = code.toLowerCase();
    const matches = pending.filter((row) => row.id.toLowerCase().startsWith(lowerCode));
    if (matches.length === 0) {
      notes.push(`查無代碼 ${code}`);
      continue;
    }
    if (matches.length > 1) {
      notes.push(`代碼 ${code} 對到多筆，請用更長碼。`);
      continue;
    }
    idsToHandle.add(matches[0].id);
  }

  const handledIds = [...idsToHandle];
  await markDraftInquiriesHandled(env.DB, handledIds);

  const lines = handledIds.length > 0 ? [`已銷單 ${handledIds.length} 筆`] : [];
  lines.push(...notes);
  await safeReply(env, event.replyToken, lines.join("\n"));
  return { handled: true, kind: "watchdog_command" };
}

function buildWatchdogOverdueMessage(rows: DraftInquiryRow[], now: Date): string {
  const lines = ["民宿營運中台待回看門狗", `逾時未回：${rows.length} 筆`];
  for (const row of rows) {
    const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(row.created_at)) / 60_000));
    const shortCode = shortDraftId(row.id);
    lines.push(`- ${shortCode}｜等 ${minutes} 分鐘`);
    lines.push(`客人原文：${row.text}`);
    lines.push(`銷單指令：銷單 ${shortCode}`);
  }
  lines.push("全部銷單：銷單全部");
  return lines.join("\n");
}

async function listOverduePendingDraftInquiries(db: D1Database, now: Date): Promise<DraftInquiryRow[]> {
  const cutoffIso = new Date(now.getTime() - overdueWindowMillis).toISOString();
  const minIso = new Date(now.getTime() - maxLookbackMillis).toISOString();
  const exclusion = await guestOnlyExclusionSql(db, "line_user_id");
  const result = await db
    .prepare(
      `SELECT * FROM draft_inquiries
       WHERE status = 'pending' AND created_at <= ? AND created_at >= ?
       ${exclusion.sql}
       ORDER BY created_at ASC`
    )
    .bind(cutoffIso, minIso, ...exclusion.values)
    .all<DraftInquiryRow>();
  return result.results ?? [];
}

async function listPendingDraftInquiries(db: D1Database): Promise<DraftInquiryRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM draft_inquiries
       WHERE status = 'pending'
       ORDER BY created_at ASC`
    )
    .all<DraftInquiryRow>();
  return result.results ?? [];
}

async function markDraftInquiriesHandled(db: D1Database, ids: string[]): Promise<void> {
  for (const id of ids) {
    await db
      .prepare("UPDATE draft_inquiries SET status = 'handled' WHERE id = ? AND status = 'pending'")
      .bind(id)
      .run();
  }
}

async function hasOverdueNotificationLog(db: D1Database, draftId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM notification_log WHERE order_no = ? AND kind = ? LIMIT 1")
    .bind(`draft_inquiry_overdue:${draftId}`, overdueKind)
    .first<{ id: string }>();
  return Boolean(row);
}

async function insertOverdueNotificationLog(
  db: D1Database,
  args: {
    draftId: string;
    target: string;
    sentAt: string;
    payloadPreview: string;
  }
): Promise<void> {
  const updatedAt = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO notification_log (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', NULL)`
    )
    .bind(
      crypto.randomUUID(),
      `draft_inquiry_overdue:${args.draftId}`,
      overdueKind,
      args.target,
      args.sentAt,
      updatedAt,
      args.payloadPreview
    )
    .run();
}

async function safeReply(env: Env, replyToken: string | undefined, text: string): Promise<void> {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return;
  }

  try {
    const response = await reply(env, replyToken, [textMessage(text)]);
    if (!response.ok) {
      console.error("watchdog.reply.failed", { status: response.status });
    }
  } catch (error) {
    console.error("watchdog.reply.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
}

function shortDraftId(id: string): string {
  return id.slice(0, 8);
}

function preview(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}
