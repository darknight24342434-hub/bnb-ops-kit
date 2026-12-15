import { listLineAiRepliesAfter, type LineAiReplyEvidence } from "./lineAiFollowup";
import { unverifiedLineAiReplySql } from "./lineReplyResolution.mjs";
﻿import type { Env } from "./config";
import { textMessage } from "./line/client";
import { claimThenSend, d1Changes, normalizeClaimSendError } from "./line/sendClaim";
import { queueDirectReplyForLineOaBrowserFallback, sendCustomerPush } from "./replyAuthority";
import {
  getThereAutoReplyPaused,
  getThereDirectReplyAllowlist,
  getThereReplyPriority,
  guardThereReply
} from "./there";
import type { InboxRow } from "./thereInbox";
import { getStoredMediaManifest, type StoredMediaManifest } from "./thereMedia";
import { buildD1AvailabilityContext } from "./d1Availability";
import { FAST_TEXT_ACK, SHADOW_MAX_AGE_MS } from "./replyConstants";

// AI小幫手拉取橋接：local-node 定時拉取所有尚未回覆的 1:1 客人文字、圖片與貼圖訊息。
// priority list 只決定拉取順序，不是准入名單，也不授予自動發送權。

const PENDING_BATCH_LIMIT = 10; // 契約：一次上限 10 筆，舊的先回
const HISTORY_LIMIT = 20; // 客人側歷史最多帶最近 20 則（出向回覆從未落庫，組不出 assistant 側）
const UNANSWERED_LIMIT = 20; // 同一聊天室一次合併的未回答客訊上限
const MEDIA_SYNC_LIMIT = 100;

// D1 production does not resolve `inbox.*` when it is referenced from a
// scalar subquery nested inside another correlated subquery. Rank the
// matching shadow row first, then check newer messages against that row.
export const BRIDGE_PENDING_SQL = `WITH candidates AS (
             SELECT inbox.id, inbox.target, inbox.message_type, inbox.payload, inbox.received_at,
                    CASE WHEN instr(',' || ? || ',', ',' || inbox.target || ',') > 0 THEN 0 ELSE 1 END AS priority_rank,
                    original.chat_id AS shadow_chat_id, original.msg_time,
                    ROW_NUMBER() OVER (
                      PARTITION BY inbox.id
                      ORDER BY CASE WHEN original.id=inbox.id THEN 0 ELSE 1 END,
                               original.msg_time DESC
                    ) AS match_rank
             FROM there_inbox AS inbox
             JOIN console_shadow_messages AS original
               ON original.direction='guest' AND original.id=inbox.id
             WHERE inbox.status='pending' AND inbox.source_type='user'
               AND inbox.target<>?
               AND COALESCE(original.nickname, '') NOT LIKE '%民宿房務%'
               AND EXISTS (
                 SELECT 1 FROM console_shadow_scans
                 WHERE ok=1 AND run_at >= ?
               )
           ), matched AS (
             SELECT * FROM candidates WHERE match_rank=1
           ), latest_per_conversation AS (
             SELECT matched.*,
                    ROW_NUMBER() OVER (
                      PARTITION BY matched.target
                      ORDER BY matched.received_at DESC, matched.id DESC
                    ) AS conversation_rank
             FROM matched
           )
           SELECT id, target, message_type, payload, received_at
             FROM latest_per_conversation AS candidate
           WHERE conversation_rank=1
              AND NOT EXISTS (
                SELECT 1 FROM console_shadow_messages AS newer
                WHERE newer.chat_id=candidate.shadow_chat_id AND newer.msg_time > candidate.msg_time
                  AND newer.direction='oa'
                  AND COALESCE(newer.text, '')<>?
                  AND NOT ${unverifiedLineAiReplySql("newer")}
             )
            ORDER BY priority_rank ASC, received_at ASC LIMIT ?`;

export interface BridgeHistoryEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  message_type: InboxRow["message_type"];
  media?: StoredMediaManifest;
  sticker?: BridgeStickerMetadata;
}

export interface BridgeStickerMetadata {
  package_id: string | null;
  sticker_id: string | null;
  resource_type: string | null;
  keywords: string[];
  text: string | null;
}

export interface BridgePendingItem {
  line_ai_replies?: LineAiReplyEvidence[];
  id: string;
  message_type: InboxRow["message_type"];
  text: string;
  received_at: string;
  history: BridgeHistoryEntry[];
  unanswered_messages: BridgeHistoryEntry[];
  booking_context: Record<string, unknown>;
  media?: StoredMediaManifest;
  sticker?: BridgeStickerMetadata;
}

export interface BridgeMediaSyncItem {
  id: string;
  media: StoredMediaManifest;
}

export type BridgeReplyOutcome =
  | { ok: true; sent: true }
  | { ok: true; sent: false; blocked: true; review_item_id: string }
  | { ok: false; error: "not_found" }
  | { ok: false; error: "already_replied" }
  | { ok: false; error: "paused" }
  | { ok: false; error: "freshness_unavailable"; reason: string }
  | { ok: false; error: "stale_conversation"; reason: string }
  | { ok: false; error: "guard_rejected"; reason: string }
  | { ok: false; error: "push_failed" };

// 拉待回覆清單：所有 1:1 客人都可進入；priority list 成員先處理，其餘依時間排序。
// 文字、圖片、貼圖皆進同一交接契約；圖片內容由受保護的分塊端點交給 local-node 永久保存。
export async function listBridgePendingItems(db: D1Database, cleaningGroupTarget = ""): Promise<BridgePendingItem[]> {
  const priority = await getThereReplyPriority(db);
  const priorityCsv = priority.join(",");
  const rows =
    (
      await db
        .prepare(BRIDGE_PENDING_SQL)
        .bind(
          priorityCsv,
          cleaningGroupTarget.trim() || "__no_cleaning_group__",
          new Date(Date.now() - SHADOW_MAX_AGE_MS).toISOString(),
          FAST_TEXT_ACK,
          PENDING_BATCH_LIMIT
        )
        .all<Pick<InboxRow, "id" | "target" | "message_type" | "payload" | "received_at">>()
    ).results ?? [];

  const items: BridgePendingItem[] = [];
  for (const row of rows) {
    const media = row.message_type === "image" ? await safeMediaManifest(db, row.id) : null;
    const sticker = row.message_type === "sticker" ? parseStickerMetadata(row.payload) : null;
    const history = await buildHistory(db, row.target, row.id);
    const unansweredMessages = await buildUnansweredMessages(db, row.target, row.received_at, row.id);
    const lineAiReplies = await listLineAiRepliesAfter(db, row.id);
    const bookingContext = await buildBookingContext(db, row.target);
    const availability = await buildD1AvailabilityContext(
      db,
      describeInboxMessage(row.message_type, row.payload),
      history.map((entry) => entry.text)
    );
    if (availability) bookingContext.availability = availability;
    items.push({
      id: row.id,
      message_type: row.message_type,
      text: describeInboxMessage(row.message_type, row.payload),
      received_at: row.received_at,
      history,
      unanswered_messages: unansweredMessages,
      booking_context: bookingContext,
      line_ai_replies: lineAiReplies,
      ...(media ? { media } : {}),
      ...(sticker ? { sticker } : {})
    });
  }
  return items;
}

// A guest may send A and then B before the answer to A is generated.  Keep the
// messages as one ordered unit so the model can decide whether B repeats A or
// introduces a second question.  Only rows still marked pending are bundled.
async function buildUnansweredMessages(
  db: D1Database,
  target: string,
  throughReceivedAt: string,
  throughId: string
): Promise<BridgeHistoryEntry[]> {
  const rows =
    (
      await db
        .prepare(
          `SELECT id, message_type, payload, received_at FROM there_inbox
           WHERE target=? AND source_type='user' AND status='pending'
             AND (received_at<? OR (received_at=? AND id<=?))
             AND NOT EXISTS (
               SELECT 1
                 FROM console_shadow_messages AS original
                 JOIN console_shadow_messages AS newer
                   ON newer.chat_id=original.chat_id
                  AND newer.msg_time>original.msg_time
                  AND newer.direction='oa'
                  AND COALESCE(newer.text, '')<>?
                  AND NOT ${unverifiedLineAiReplySql("newer")}
                WHERE original.id=there_inbox.id
                  AND original.direction='guest'
             )
           ORDER BY received_at ASC, id ASC LIMIT ?`
        )
        .bind(target, throughReceivedAt, throughReceivedAt, throughId, FAST_TEXT_ACK, UNANSWERED_LIMIT)
        .all<Pick<InboxRow, "id" | "message_type" | "payload" | "received_at">>()
    ).results ?? [];
  const messages: BridgeHistoryEntry[] = [];
  for (const row of rows) {
    const media = row.message_type === "image" ? await safeMediaManifest(db, row.id) : null;
    const sticker = row.message_type === "sticker" ? parseStickerMetadata(row.payload) : null;
    messages.push({
      id: row.id,
      role: "user",
      text: describeInboxMessage(row.message_type, row.payload),
      at: row.received_at,
      message_type: row.message_type,
      ...(media ? { media } : {}),
      ...(sticker ? { sticker } : {})
    });
  }
  return messages;
}

// Media archiving is independent from reply generation. A picture that LINE,
// the owner, or Codex already answered must still be copied to local-node so later
// conversation context can use the original bytes without reopening LINE OA.
export async function listBridgeMediaSyncItems(db: D1Database): Promise<BridgeMediaSyncItem[]> {
  const rows =
    (
      await db
        .prepare(
          `SELECT message_id, mime_type, byte_length, sha256, chunk_count FROM there_media
           WHERE media_kind='image' AND status='ready'
             AND mime_type IS NOT NULL AND sha256 IS NOT NULL AND chunk_count>0
           ORDER BY stored_at DESC LIMIT ?`
        )
        .bind(MEDIA_SYNC_LIMIT)
        .all<{
          message_id: string;
          mime_type: string;
          byte_length: number;
          sha256: string;
          chunk_count: number;
        }>()
    ).results ?? [];
  return rows.map((row) => ({
    id: row.message_id,
    media: {
      kind: "image",
      mime_type: row.mime_type,
      byte_length: Number(row.byte_length),
      sha256: row.sha256,
      chunk_count: Number(row.chunk_count),
      download_path: `/there/bridge/media/${encodeURIComponent(row.message_id)}`
    }
  }));
}

// 客人側單向歷史（出向回覆從未落庫，組不出 assistant 角色；契約依現有紀錄能組多少組多少）。
async function buildHistory(db: D1Database, target: string, excludeId: string): Promise<BridgeHistoryEntry[]> {
  try {
    const rows =
      (
        await db
          .prepare(
            `SELECT id, message_type, payload, received_at FROM there_inbox
             WHERE target = ? AND id != ?
             ORDER BY received_at DESC LIMIT ?`
          )
          .bind(target, excludeId, HISTORY_LIMIT)
          .all<Pick<InboxRow, "id" | "message_type" | "payload" | "received_at">>()
      ).results ?? [];
    const history: BridgeHistoryEntry[] = [];
    for (const row of rows.reverse()) {
      const media = row.message_type === "image" ? await safeMediaManifest(db, row.id) : null;
      const sticker = row.message_type === "sticker" ? parseStickerMetadata(row.payload) : null;
      history.push({
        id: row.id,
        role: "user",
        text: describeInboxMessage(row.message_type, row.payload),
        at: row.received_at,
        message_type: row.message_type,
        ...(media ? { media } : {}),
        ...(sticker ? { sticker } : {})
      });
    }
    return history;
  } catch (error) {
    console.warn("there.bridge_pending.history_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return [];
  }
}

async function safeMediaManifest(db: D1Database, messageId: string): Promise<StoredMediaManifest | null> {
  try {
    return await getStoredMediaManifest(db, messageId);
  } catch (error) {
    console.warn("there.bridge_pending.media_manifest_failed", {
      id: messageId,
      message: error instanceof Error ? error.message : "unknown_error"
    });
    return null;
  }
}

function describeInboxMessage(messageType: InboxRow["message_type"], payload: string | null): string {
  if (messageType === "image") return "[圖片]";
  if (messageType === "sticker") {
    const sticker = parseStickerMetadata(payload);
    const details = [
      sticker?.text,
      sticker?.keywords?.length ? `關鍵字：${sticker.keywords.join("、")}` : null,
      sticker?.sticker_id ? `stickerId=${sticker.sticker_id}` : null
    ].filter(Boolean);
    return details.length > 0 ? `[貼圖] ${details.join("；")}` : "[貼圖]";
  }
  return payload ?? "";
}

function parseStickerMetadata(payload: string | null): BridgeStickerMetadata | null {
  if (!payload) return null;
  try {
    const raw = JSON.parse(payload) as Record<string, unknown>;
    return {
      package_id: typeof raw.package_id === "string" ? raw.package_id : null,
      sticker_id: typeof raw.sticker_id === "string" ? raw.sticker_id : null,
      resource_type: typeof raw.resource_type === "string" ? raw.resource_type : null,
      keywords: Array.isArray(raw.keywords) ? raw.keywords.filter((value): value is string => typeof value === "string") : [],
      text: typeof raw.text === "string" ? raw.text : null
    };
  } catch {
    return null;
  }
}

interface BookingContextRow {
  checkin_date: string | null;
  checkout_date: string | null;
  building: string | null;
  room_type_raw: string | null;
  total_amount: number | null;
  amount_unpaid: number | null;
  payment_status: string | null;
}

// 訂房脈絡（欄位在端點層裁剪：不帶姓名/電話/訂單號等不必要個資）。查無＝空物件。
async function buildBookingContext(db: D1Database, target: string): Promise<Record<string, unknown>> {
  try {
    const row = await db
      .prepare(
        `SELECT checkin_date, checkout_date, building, room_type_raw, total_amount, amount_unpaid, payment_status
         FROM bookings WHERE line_user_id = ? ORDER BY checkin_date DESC LIMIT 1`
      )
      .bind(target)
      .first<BookingContextRow>();
    return row ? { ...row } : {};
  } catch (error) {
    console.warn("there.bridge_pending.booking_context_failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return {};
  }
}

// 收回覆：再驗全域 pause → 守門 → 原子認領。一般客人的草稿由 reply authority
// 轉進業主待審，不在此處直接送出；priority list 不影響發送權。
export async function handleBridgeReply(
  env: Env,
  db: D1Database,
  id: string,
  reply: string
): Promise<BridgeReplyOutcome> {
  const row = await db
    .prepare("SELECT * FROM there_inbox WHERE id = ?")
    .bind(id)
    .first<InboxRow>();
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  if (row.status !== "pending") {
    return { ok: false, error: "already_replied" };
  }
  const sourceNickname = await db
    .prepare("SELECT nickname FROM console_shadow_messages WHERE id=?")
    .bind(row.id)
    .first<{ nickname: string | null }>();
  if (
    row.source_type !== "user" ||
    (env.CLEANING_GROUP_TARGET?.trim() && row.target === env.CLEANING_GROUP_TARGET.trim()) ||
    /房務(?:群|$)|民宿房務/u.test(sourceNickname?.nickname ?? "")
  ) {
    return { ok: false, error: "paused" }; // 群組不自動回（group_reply_disabled 既有語意）
  }

  if (await getThereAutoReplyPaused(db)) {
    return { ok: false, error: "paused" };
  }

  const guard = guardThereReply(reply);
  if (!guard.ok) {
    console.warn("there.bridge_reply.blocked", { id, reason: guard.reason });
    return { ok: false, error: "guard_rejected", reason: guard.reason };
  }

  const unansweredMessages = await buildUnansweredMessages(db, row.target, row.received_at, row.id);
  const bundledMessageIds = unansweredMessages.map((message) => message.id);
  const bundledSourceText = formatBundledSourceText(unansweredMessages, row);

  // 發送前二次核對 LINE OA 後台抄本。掃描過舊、原訊息尚未進帳本時一律拒發；
  // 若原訊息後已有任何新事件（人工/平台回覆或客人續問），這筆就不再自動回。
  const freshness = await checkShadowFreshness(db, row);
  if (!freshness.ok) {
    if (freshness.unavailable) {
      console.warn("there.bridge_reply.freshness_unavailable", { id, reason: freshness.reason });
      return { ok: false, error: "freshness_unavailable", reason: freshness.reason };
    }
    await handleStaleBridgeRow(db, id, freshness.reason);
    console.warn("there.bridge_reply.stale_conversation", { id, reason: freshness.reason });
    return { ok: false, error: "stale_conversation", reason: freshness.reason };
  }

  const directReplyAllowlist = await getThereDirectReplyAllowlist(db);
  const lineAiReplies = await listLineAiRepliesAfter(db, row.id);
  const directReplyAllowed = directReplyAllowlist.includes(row.target) && lineAiReplies.length === 0;

  // 原子認領：只有 pending→done 這一次轉移會成功，並發重送搶不到就回 already_replied。
  // last_error='bridge_reply_claimed' is a claim marker held in the legacy error column, not an error.
  const claimed = await claimThenSend({
    claim: () =>
      db
        .prepare("UPDATE there_inbox SET status='done', last_error='bridge_reply_claimed', updated_at=? WHERE id=? AND status='pending'")
        .bind(new Date().toISOString(), id)
        .run(),
    send: () =>
      directReplyAllowed
        ? queueDirectReplyForLineOaBrowserFallback(db, {
            conversationId: row.target,
            sourceMessageId: row.id,
            sourceText: bundledSourceText,
            draftText: reply,
            // Exact direct-reply allowlist work remains audited in D1 but is
            // internal, so it never appears on the owner's approval console.
            draftKind: "internal_direct_reply"
          })
        : sendCustomerPush(env, db, {
            conversationId: row.target,
            messages: [textMessage(reply)],
            sourceMessageId: row.id,
            sourceText: bundledSourceText,
            draftKind: "there_bridge_reply",
            recordSentDraft: true,
            forceReview: true
          }),
    fail: (error) =>
      markClaimedBridgeRowFailed(db, id, `bridge_reply_push_failed:${normalizeClaimSendError(error)}`)
  });
  if (!claimed.claimed) {
    return { ok: false, error: "already_replied" };
  }

  if (!claimed.sent) {
    console.error("there.bridge_reply.push_failed", { id, message: normalizeClaimSendError(claimed.error) });
    return { ok: false, error: "push_failed" };
  }

  const outcome = claimed.value;
  if (!outcome) {
    throw new Error("bridge_reply_claim_send_missing_outcome");
  }
  if (!outcome.sent) {
    if ("failed" in outcome) {
      await markClaimedBridgeRowFailed(db, id, `reply_authority_send_failed:${outcome.error}`);
      return { ok: false, error: "push_failed" };
    }
    // A review draft is a successful hand-off, not a delivery error. Complete the
    // inbox claim cleanly; the review ledger is now the source of truth.
    await markClaimedBridgeRowReviewed(db, id);
    await consolidateBridgeReviewWorkItems(db, row, outcome.reviewItem.id, bundledMessageIds);
    await markBundledRowsHandled(db, row, bundledMessageIds);
    return { ok: true, sent: false, blocked: true, review_item_id: outcome.reviewItem.id };
  }

  console.log("there.bridge_reply.delivered", { id, length: reply.length });
  await markClaimedBridgeRowSent(db, id);
  await markBundledRowsHandled(db, row, bundledMessageIds);
  return { ok: true, sent: true };
}

function formatBundledSourceText(messages: BridgeHistoryEntry[], fallback: InboxRow): string {
  if (messages.length <= 1) return describeInboxMessage(fallback.message_type, fallback.payload);
  return messages
    .map((message, index) => `【本輪待回答 ${index + 1}｜${message.at}】${message.text}`)
    .join("\n");
}

async function consolidateBridgeReviewWorkItems(
  db: D1Database,
  row: InboxRow,
  authoritativeReviewId: string,
  bundledMessageIds: string[]
): Promise<void> {
  const now = new Date().toISOString();
  try {
    for (const sourceMessageId of bundledMessageIds) {
      await db
        .prepare(
          `UPDATE reply_review_items
           SET status='rejected',
               draft_kind=CASE
                 WHEN draft_kind='line_oa_shadow_monitor' THEN 'internal_shadow_superseded'
                 WHEN draft_kind='internal_direct_reply' THEN 'internal_direct_superseded'
                 ELSE 'internal_review_superseded'
               END,
               sent_at=NULL,
               line_status=NULL,
               blocked_reason=?,
               final_text=NULL,
               updated_at=?
           WHERE id<>?
             AND status IN ('pending','approved')
             AND draft_kind IN ('line_oa_shadow_monitor','there_bridge_reply','internal_direct_reply')
             AND conversation_id=?
             AND source_message_id=?`
        )
        .bind(
          `superseded_by_review:${authoritativeReviewId}`.slice(0, 300),
          now,
          authoritativeReviewId,
          row.target,
          sourceMessageId
        )
        .run();
    }
  } catch (error) {
    console.warn("there.bridge_reply.review_consolidation_failed", {
      id: row.id,
      reviewItemId: authoritativeReviewId,
      message: error instanceof Error ? error.message : "unknown_error"
    });
  }
}

async function markBundledRowsHandled(db: D1Database, row: InboxRow, bundledMessageIds: string[]): Promise<void> {
  try {
    const now = new Date().toISOString();
    for (const bundledId of bundledMessageIds) {
      if (bundledId === row.id) continue;
      await db
        .prepare(
          `UPDATE there_inbox
           SET status='done', last_error=?, updated_at=?
           WHERE id=? AND target=? AND source_type='user' AND status='pending'`
        )
        .bind(`bridge_bundled_into_review:${row.id}`.slice(0, 300), now, bundledId, row.target)
        .run();
    }
  } catch (error) {
    console.warn("there.bridge_reply.bundle_cleanup_failed", {
      id: row.id,
      message: error instanceof Error ? error.message : "unknown_error"
    });
  }
}

type ShadowFreshness =
  | { ok: true }
  | { ok: false; unavailable: true; reason: string }
  | { ok: false; unavailable: false; reason: string };

async function checkShadowFreshness(db: D1Database, row: InboxRow): Promise<ShadowFreshness> {
  try {
    const latest = await db
      .prepare("SELECT run_at FROM console_shadow_scans WHERE ok=1 ORDER BY run_at DESC LIMIT 1")
      .bind()
      .first<{ run_at: string }>();
    const scanTime = Date.parse(latest?.run_at ?? "");
    if (!Number.isFinite(scanTime) || Date.now() - scanTime > SHADOW_MAX_AGE_MS) {
      return { ok: false, unavailable: true, reason: "shadow_scan_stale" };
    }

    const original = await db
      .prepare(
        `SELECT id, chat_id, msg_time FROM console_shadow_messages
         WHERE direction='guest' AND id=? LIMIT 1`
      )
      .bind(row.id)
      .first<{ id: string; chat_id: string; msg_time: string }>();
    if (!original) {
      return { ok: false, unavailable: true, reason: "original_not_in_shadow" };
    }

    const newer = await db
      .prepare(
        `SELECT id, direction, sender_class, msg_time FROM console_shadow_messages
         WHERE chat_id=? AND msg_time>?
           AND (
             direction='guest'
             OR (direction='oa' AND COALESCE(text, '')<>? AND NOT ${unverifiedLineAiReplySql()})
           )
         ORDER BY msg_time ASC LIMIT 1`
      )
      .bind(original.chat_id, original.msg_time, FAST_TEXT_ACK)
      .first<{ id: string; direction: string; sender_class: string; msg_time: string }>();
    if (newer) {
      return {
        ok: false,
        unavailable: false,
        reason: newer.direction === "guest" ? "guest_followup_after_inbound" : "oa_replied_after_inbound"
      };
    }
    return { ok: true };
  } catch (error) {
    console.error("there.bridge_reply.freshness_check_failed", {
      id: row.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return { ok: false, unavailable: true, reason: "shadow_query_failed" };
  }
}

async function handleStaleBridgeRow(db: D1Database, id: string, reason: string): Promise<void> {
  if (reason === "guest_followup_after_inbound") {
    // Keep A pending.  The next pull selects newer B for the same chat and
    // returns A+B together, so neither question is lost and A is not answered
    // with a draft generated before B arrived.
    await db
      .prepare("UPDATE there_inbox SET last_error=?, updated_at=? WHERE id=? AND status='pending'")
      .bind("bridge_waiting_for_newer_guest", new Date().toISOString(), id)
      .run();
    return;
  }
  await db
    .prepare("UPDATE there_inbox SET status='done', last_error=?, updated_at=? WHERE id=? AND status='pending'")
    .bind(`shadow_freshness_blocked:${reason}`.slice(0, 300), new Date().toISOString(), id)
    .run();
}

async function markClaimedBridgeRowFailed(db: D1Database, id: string, error: string): Promise<void> {
  const result = await db
    // This last_error read checks claim ownership; bridge_reply_claimed is not a real error message.
    .prepare("UPDATE there_inbox SET status='done', last_error=?, updated_at=? WHERE id=? AND status='done' AND last_error='bridge_reply_claimed'")
    .bind(error.slice(0, 300), new Date().toISOString(), id)
    .run();
  const changes = d1Changes(result);
  if (changes !== 1) {
    console.error("there.bridge_reply.release_not_owned", {
      id,
      changes: changes ?? "unknown",
      error: error.slice(0, 120)
    });
  }
}

async function markClaimedBridgeRowSent(db: D1Database, id: string): Promise<void> {
  const result = await db
    // This last_error read checks claim ownership; bridge_reply_claimed is not a real error message.
    .prepare("UPDATE there_inbox SET status='done', last_error=NULL, updated_at=? WHERE id=? AND status='done' AND last_error='bridge_reply_claimed'")
    .bind(new Date().toISOString(), id)
    .run();
  const changes = d1Changes(result);
  if (changes !== 1) {
    console.error("there.bridge_reply.complete_not_owned", {
      id,
      changes: changes ?? "unknown"
    });
  }
}

async function markClaimedBridgeRowReviewed(db: D1Database, id: string): Promise<void> {
  const result = await db
    .prepare("UPDATE there_inbox SET status='done', last_error=NULL, updated_at=? WHERE id=? AND status='done' AND last_error='bridge_reply_claimed'")
    .bind(new Date().toISOString(), id)
    .run();
  const changes = d1Changes(result);
  if (changes !== 1) {
    console.error("there.bridge_reply.review_complete_not_owned", {
      id,
      changes: changes ?? "unknown"
    });
  }
}

