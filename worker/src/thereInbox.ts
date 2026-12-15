import { unverifiedLineAiReplySql } from "./lineReplyResolution.mjs";
import type { Env } from "./config";
import { isExcludedFromGuestTreatment } from "./internalIdentities";
import { textMessage } from "./line/client";
import { d1Changes } from "./line/sendClaim";
import type { WaitUntilContext } from "./line/router";
import {
  getThereAutoReplyPaused,
  getThereReplyPriority
} from "./there";
import { recordNotificationNotConfigured, sendReliableNotificationPush } from "./notifications";
import { ensureLineImageStored } from "./thereMedia";
import { FAST_TEXT_ACK, isLineRichMenuTrigger } from "./replyConstants";
export { FAST_TEXT_ACK } from "./replyConstants";

// LINE 訊息先落 D1，文字由 local-node 拉取橋取走產答；圖片轉人工，不再走舊推送橋。

export type InboxMessageType = "text" | "image" | "sticker";
export type InboxSourceType = "user" | "group";

export interface EnqueueInboxInput {
  id: string;
  target: string;
  sourceType: InboxSourceType;
  messageType: InboxMessageType;
  payload?: string | null;
  receivedAt: string;
}

export interface InboxRow {
  id: string;
  target: string;
  source_type: InboxSourceType;
  message_type: InboxMessageType;
  payload: string | null;
  status: "pending" | "done" | "failed" | "paused_skip";
  attempts: number;
  last_error: string | null;
  received_at: string;
  updated_at: string;
}

export const INBOX_RETRY_CRON = "* * * * *";

const RETRY_BATCH = 20;
const PENDING_BACKLOG_THRESHOLD_MINUTES = 15;
const PENDING_BACKLOG_NOTIFY_SETTING_KEY = "there_pending_backlog_last_notify_window";
const BRIDGE_REPLY_CLAIM_STUCK_THRESHOLD_MINUTES = 10;
const BRIDGE_REPLY_CLAIM_STUCK_NOTIFY_SETTING_KEY = "there_bridge_reply_claim_stuck_last_notify_window";
export async function enqueueInbox(db: D1Database, input: EnqueueInboxInput): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO there_inbox
       (id, target, source_type, message_type, payload, status, attempts, received_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
    )
    .bind(input.id, input.target, input.sourceType, input.messageType, input.payload ?? null, input.receivedAt, now)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

async function markPausedSkip(db: D1Database, id: string, reason = "auto_reply_paused"): Promise<void> {
  await db
    .prepare("UPDATE there_inbox SET status=?, last_error=?, updated_at=? WHERE id=?")
    .bind("paused_skip", reason, new Date().toISOString(), id)
    .run();
}

async function markHandled(db: D1Database, id: string, reason: string): Promise<void> {
  await db
    .prepare("UPDATE there_inbox SET status='done', last_error=?, updated_at=? WHERE id=?")
    .bind(reason, new Date().toISOString(), id)
    .run();
}

export async function processInboxItem(env: Env, row: InboxRow): Promise<"done" | "retry" | "failed" | "paused_skip"> {
  if (!env.DB) return "retry";
  try {
    if (row.source_type !== "user") {
      await markPausedSkip(env.DB, row.id, "group_reply_disabled");
      return "paused_skip";
    }

    if (row.message_type === "text" && isLineRichMenuTrigger(row.payload)) {
      await markHandled(env.DB, row.id, "line_rich_menu_trigger_auto_reply_managed");
      return "done";
    }

    const priority = await getThereReplyPriority(env.DB);
    if (await isExcludedFromGuestTreatment(env.DB, row.target, priority)) {
      await markPausedSkip(env.DB, row.id, "internal_identity");
      return "paused_skip";
    }

    // 媒體必須先保存；全域暫停只停止回覆，不能讓 LINE 的暫存圖片過期消失。
    if (row.message_type === "image") {
      try {
        await ensureLineImageStored(env, row.id);
      } catch (error) {
        console.warn("there.media.capture_retry", {
          id: row.id,
          message: error instanceof Error ? error.message : "unknown_error"
        });
      }
      return "retry";
    }

    if (row.message_type === "sticker") {
      return "retry";
    }

    if (await getThereAutoReplyPaused(env.DB)) {
      await markPausedSkip(env.DB, row.id);
      return "paused_skip";
    }

    // Never send an acknowledgement directly from the webhook path. LINE OA
    // keyword/rich-menu replies can arrive within the same second, while the
    // OA scanner observes them on the next pass. Sending here races that
    // evidence and bypasses the owner's review gate.
    return "retry";
  } catch (error) {
    console.error("there.inbox.process_item_failed", {
      id: row.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return "retry";
  }
}

export async function enqueueAndProcess(env: Env, input: EnqueueInboxInput, ctx?: WaitUntilContext): Promise<void> {
  if (!env.DB) return;
  let priority: string[] = [];
  if (input.sourceType === "user") {
    try {
      priority = await getThereReplyPriority(env.DB);
    } catch (error) {
      console.warn("there.reply_priority.load_failed", {
        message: error instanceof Error ? error.message : "unknown error"
      });
    }
  }
  if (input.sourceType === "user" && (await isExcludedFromGuestTreatment(env.DB, input.target, priority))) {
    console.log("there.inbox.internal_identity.skipped", {
      id: input.id,
      target: input.target,
      messageType: input.messageType
    });
    return;
  }
  let fresh: boolean;
  try {
    fresh = await enqueueInbox(env.DB, input);
  } catch (error) {
    console.error("there.inbox.enqueue_failed", {
      id: input.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return;
  }
  if (!fresh) return;
  if (input.messageType === "text" && isLineRichMenuTrigger(input.payload)) {
    await markHandled(env.DB, input.id, "line_rich_menu_trigger_auto_reply_managed");
    return;
  }
  const row: InboxRow = {
    id: input.id,
    target: input.target,
    source_type: input.sourceType,
    message_type: input.messageType,
    payload: input.payload ?? null,
    status: "pending",
    attempts: 0,
    last_error: null,
    received_at: input.receivedAt,
    updated_at: input.receivedAt
  };
  const task = processInboxItem(env, row)
    .then(() => undefined)
    .catch((error) => {
      console.error("there.inbox.process_failed", {
        id: row.id,
        message: error instanceof Error ? error.message : "unknown error"
      });
    });
  if (ctx) {
    ctx.waitUntil(task);
  } else {
    await task;
  }
}

export async function runInboxRetry(env: Env): Promise<{ scanned: number; done: number; failed: number; retry: number; paused_skip: number }> {
  if (!env.DB) return { scanned: 0, done: 0, failed: 0, retry: 0, paused_skip: 0 };
  await reconcilePendingInboxFromShadow(env.DB);
  const rows =
    (
      await env.DB.prepare("SELECT * FROM there_inbox WHERE status='pending' ORDER BY received_at ASC LIMIT ?")
        .bind(RETRY_BATCH)
        .all<InboxRow>()
    ).results ?? [];
  let done = 0;
  let failed = 0;
  let retry = 0;
  let pausedSkip = 0;
  for (const row of rows) {
    const r = await processInboxItem(env, row);
    if (r === "done") done++;
    else if (r === "failed") failed++;
    else if (r === "paused_skip") pausedSkip++;
    else retry++;
  }
  if (rows.length > 0) {
    console.log("there.inbox.retry", { scanned: rows.length, done, failed, retry, paused_skip: pausedSkip });
  }
  return { scanned: rows.length, done, failed, retry, paused_skip: pausedSkip };
}

export async function reconcilePendingInboxFromShadow(db: D1Database): Promise<number> {
  const now = new Date().toISOString();
  try {
    const result = await db
      .prepare(
        `UPDATE there_inbox
         SET status='done', last_error='shadow_freshness_blocked:oa_replied_after_inbound', updated_at=?
         WHERE id IN (
           SELECT inbox.id
           FROM there_inbox AS inbox
           JOIN console_shadow_messages AS original
             ON original.id=inbox.id AND original.direction='guest'
           WHERE inbox.status='pending' AND inbox.source_type='user'
             AND EXISTS (
               SELECT 1 FROM console_shadow_messages AS newer
               WHERE newer.chat_id=original.chat_id AND newer.msg_time>original.msg_time
                 AND newer.direction='oa'
                 AND NOT (newer.text=?)
                  AND NOT ${unverifiedLineAiReplySql("newer")}
             )
           ORDER BY inbox.received_at ASC LIMIT 100
         )`
      )
      .bind(now, FAST_TEXT_ACK)
      .run();
    return d1Changes(result) ?? 0;
  } catch (error) {
    console.warn("there.inbox.shadow_reconcile_failed", {
      message: error instanceof Error ? error.message : "unknown_error"
    });
    return 0;
  }
}

export async function notifyPendingInboxBacklogIfNeeded(
  env: Env,
  now = new Date()
): Promise<"sent" | "already_sent" | "not_needed" | "not_configured" | "failed"> {
  if (!env.DB) {
    console.warn("there.inbox.pending_backlog.skipped", { reason: "database_not_configured" });
    return "not_configured";
  }

  const thresholdIso = new Date(now.getTime() - PENDING_BACKLOG_THRESHOLD_MINUTES * 60 * 1000).toISOString();
  const backlog = await env.DB.prepare(
    `SELECT COUNT(*) AS count, MIN(received_at) AS oldest_received_at
     FROM there_inbox i
     WHERE i.status='pending'
       AND i.source_type='user'
       AND i.message_type='text'
       AND i.received_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM reply_review_items r
         WHERE r.source_message_id=i.id
       )
       AND NOT EXISTS (
         SELECT 1
         FROM console_shadow_messages original
         JOIN console_shadow_messages newer
            ON newer.chat_id=original.chat_id
           AND julianday(newer.msg_time)>julianday(original.msg_time)
           AND newer.direction='oa'
           AND COALESCE(newer.text, '') <> ?
                  AND NOT ${unverifiedLineAiReplySql("newer")}
         WHERE original.id=i.id AND original.direction='guest'
       )`
  )
    .bind(thresholdIso, FAST_TEXT_ACK)
    .first<{ count: number; oldest_received_at: string | null }>();
  const count = Number(backlog?.count ?? 0);
  if (count <= 0 || !backlog?.oldest_received_at) {
    return "not_needed";
  }

  const windowKey = hourlyWindowKey(now);
  const lastWindow = await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?")
    .bind(PENDING_BACKLOG_NOTIFY_SETTING_KEY)
    .first<{ value: string }>();
  if (lastWindow?.value === windowKey) {
    return "already_sent";
  }

  if (!env.MANAGER_NOTIFY_TARGET) {
    console.warn("there.inbox.pending_backlog.skipped", {
      reason: "MANAGER_NOTIFY_TARGET_not_configured",
      count,
      oldest_received_at: backlog.oldest_received_at
    });
    await recordNotificationNotConfigured(env.DB, {
      kind: "pending_inbox_backlog",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: now.toISOString(),
      payloadPreview: `pending inbox backlog skipped: count=${count}`
    });
    return "not_configured";
  }

  const waitingMinutes = Math.max(
    0,
    Math.floor((now.getTime() - Date.parse(backlog.oldest_received_at)) / 60000)
  );
  const messageText = buildPendingInboxBacklogMessage(count, waitingMinutes);

  try {
    const result = await sendReliableNotificationPush(env.DB, env, {
      orderNo: `pending_inbox_backlog:${windowKey}`,
      kind: "pending_inbox_backlog",
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      sentAt: now.toISOString(),
      payloadPreview: messageText.slice(0, 500)
    });
    if (result.status !== "sent") {
      console.error("there.inbox.pending_backlog.push_failed", {
        error: result.error
      });
      return "failed";
    }
  } catch (error) {
    console.error("there.inbox.pending_backlog.push_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return "failed";
  }

  await env.DB.prepare(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  )
    .bind(PENDING_BACKLOG_NOTIFY_SETTING_KEY, windowKey, now.toISOString())
    .run();
  return "sent";
}

export async function notifyStuckBridgeReplyClaimsIfNeeded(
  env: Env,
  now = new Date()
): Promise<"sent" | "already_sent" | "not_needed" | "not_configured" | "failed" | "skipped"> {
  if (!env.DB) {
    console.warn("there.bridge_reply.claim_stuck.skipped", { reason: "database_not_configured" });
    return "not_configured";
  }

  const thresholdIso = new Date(now.getTime() - BRIDGE_REPLY_CLAIM_STUCK_THRESHOLD_MINUTES * 60 * 1000).toISOString();
  const stuck = await env.DB.prepare(
    `SELECT COUNT(*) AS count,
            MIN(updated_at) AS oldest_updated_at,
            GROUP_CONCAT(target) AS conversation_ids
     FROM (
       SELECT target, updated_at
       FROM there_inbox
       WHERE status='done'
         AND last_error='bridge_reply_claimed'
         AND updated_at <= ?
       ORDER BY updated_at ASC
       LIMIT 20
     )`
  )
    .bind(thresholdIso)
    // last_error='bridge_reply_claimed' is a bridge-send claim marker in the legacy error column, not a real error.
    .first<{ count: number; oldest_updated_at: string | null; conversation_ids: string | null }>();
  const count = Number(stuck?.count ?? 0);
  if (count <= 0 || !stuck?.oldest_updated_at) {
    return "not_needed";
  }

  const windowKey = hourlyWindowKey(now);
  const lastWindow = await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?")
    .bind(BRIDGE_REPLY_CLAIM_STUCK_NOTIFY_SETTING_KEY)
    .first<{ value: string }>();
  if (lastWindow?.value === windowKey) {
    return "already_sent";
  }

  const stuckMinutes = Math.max(
    0,
    Math.floor((now.getTime() - Date.parse(stuck.oldest_updated_at)) / 60000)
  );
  const conversations = uniqueList((stuck.conversation_ids ?? "").split(",")).slice(0, 5);
  const messageText = buildStuckBridgeReplyClaimMessage(count, stuckMinutes, conversations);
  const sentAt = now.toISOString();

  if (!env.MANAGER_NOTIFY_TARGET) {
    console.warn("there.bridge_reply.claim_stuck.skipped", {
      reason: "MANAGER_NOTIFY_TARGET_not_configured",
      count,
      oldest_updated_at: stuck.oldest_updated_at,
      conversation_ids: conversations
    });
    await recordNotificationNotConfigured(env.DB, {
      kind: "bridge_reply_claim_stuck",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt,
      payloadPreview: messageText.slice(0, 500)
    });
    return "not_configured";
  }

  try {
    const result = await sendReliableNotificationPush(env.DB, env, {
      orderNo: `bridge_reply_claim_stuck:${windowKey}`,
      kind: "bridge_reply_claim_stuck",
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      sentAt,
      payloadPreview: messageText.slice(0, 500),
      enforceReplyAuthority: true,
      draftKind: "notification:bridge_reply_claim_stuck"
    });
    if (result.status === "sent" || result.status === "skipped") {
      await env.DB.prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      )
        .bind(BRIDGE_REPLY_CLAIM_STUCK_NOTIFY_SETTING_KEY, windowKey, sentAt)
        .run();
      return result.status;
    }
    if (result.status === "already_sent") {
      return "already_sent";
    }
    console.error("there.bridge_reply.claim_stuck.push_failed", { error: result.error });
    return "failed";
  } catch (error) {
    console.error("there.bridge_reply.claim_stuck.push_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return "failed";
  }
}

function buildPendingInboxBacklogMessage(count: number, waitingMinutes: number): string {
  return [
    "There 待答積壓提醒",
    `超過 ${PENDING_BACKLOG_THRESHOLD_MINUTES} 分鐘未處理：${count} 件`,
    `最舊一筆等待：約 ${waitingMinutes} 分鐘`,
    "請管家檢查待答區或橋接處理狀態。"
  ].join("\n");
}

function buildStuckBridgeReplyClaimMessage(count: number, stuckMinutes: number, conversations: string[]): string {
  return [
    "There bridge reply claim stuck",
    `stuck claims over ${BRIDGE_REPLY_CLAIM_STUCK_THRESHOLD_MINUTES} minutes: ${count}`,
    `oldest stuck for about ${stuckMinutes} minutes`,
    `conversations: ${conversations.length > 0 ? conversations.join(", ") : "unknown"}`,
    "Action: check there_inbox rows where status=done and last_error=bridge_reply_claimed."
  ].join("\n");
}

function hourlyWindowKey(now: Date): string {
  return now.toISOString().slice(0, 13);
}

function uniqueList(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
