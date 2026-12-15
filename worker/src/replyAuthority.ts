import { unverifiedLineAiReplySql } from "./lineReplyResolution.mjs";
import type { Env } from "./config";
import { profile, push, reply as lineReply, textMessage, type LineOutboundMessage } from "./line/client";
import { claimThenSend, d1Changes, normalizeClaimSendError } from "./line/sendClaim";
import { FAST_TEXT_ACK, SHADOW_MAX_AGE_MS } from "./replyConstants";

export function stripThereReplySignature(text: string): string {
  // Only remove complete trailing signature lines; preserve quoted/body text.
  let body = text.trimEnd();
  while (/(?:^|\n)[ \t]*— there[ \t]*$/.test(body)) {
    body = body.replace(/(?:^|\n)[ \t]*— there[ \t]*$/, "").trimEnd();
  }
  return body.trim() ? body : "";
}

function customerSystemReply(text: string, kind: string): string {
  return kind === "there_bridge_reply" || kind === "internal_direct_reply"
    ? stripThereReplySignature(text) : text;
}

function validateReplyText(text: string): void {
  if (!text.trim()) throw new ReplyReviewError("edited_text_required");
  if (text.length > 5000) throw new ReplyReviewError("reply_text_too_long");
}

export type ReplyAuthorityStatus = "auto" | "human" | "hold";
export type ReviewDecision = "send_as_is" | "send_edited" | "reject_to_human";

const SENT_REVIEW_INTERNAL_CONVERSATION_IDS = [
  "U00000000000000000000000000000001",
  "U00000000000000000000000000000002",
  "U00000000000000000000000000000003"
] as const;

export interface ReplyAuthorityState {
  conversation_id: string;
  status: ReplyAuthorityStatus;
  claimed_by: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReplyReviewItem {
  id: string;
  conversation_id: string;
  source_message_id: string | null;
  source_text: string | null;
  draft_text: string;
  draft_kind: string;
  status: "pending" | "owner_replied" | "line_replied" | "sending" | "sent" | "approved" | "edited" | "rejected" | "failed";
  decision: ReviewDecision | null;
  decided_by: string | null;
  decided_at: string | null;
  sent_at: string | null;
  line_status: number | null;
  blocked_reason: string | null;
  final_text: string | null;
  annotation: string | null;
  created_at: string;
  updated_at: string;
  line_ai_reply_text?: string | null;
  customer_text?: string | null;
  customer_received_at?: string | null;
  conversation_status?: ReplyAuthorityStatus;
  source_display_name?: string | null;
}

export interface ReplyReviewDraftInput {
  conversationId: string;
  sourceMessageId: string;
  sourceText: string;
  draftText: string;
  draftKind: string;
}

export type CustomerSendOutcome =
  | { ok: true; sent: true; reviewItem: ReplyReviewItem | null; lineStatus: number }
  | { ok: true; sent: false; blocked: true; state: ReplyAuthorityState; reviewItem: ReplyReviewItem }
  | { ok: true; sent: false; failed: true; reviewItem: ReplyReviewItem; error: string; lineStatus: number | null };

export async function getReplyAuthorityState(db: D1Database, conversationId: string): Promise<ReplyAuthorityState> {
  const row = await db
    .prepare("SELECT * FROM conversation_reply_states WHERE conversation_id = ?")
    .bind(conversationId)
    .first<ReplyAuthorityState>();
  const now = new Date().toISOString();
  return row ?? {
    conversation_id: conversationId,
    status: "auto",
    claimed_by: null,
    reason: null,
    created_at: now,
    updated_at: now
  };
}

export async function setReplyAuthorityState(
  db: D1Database,
  args: {
    conversationId: string;
    status: ReplyAuthorityStatus;
    actor: string;
    reason?: string | null;
    claimedBy?: string | null;
  }
): Promise<ReplyAuthorityState> {
  const now = new Date().toISOString();
  const before = await getReplyAuthorityState(db, args.conversationId);
  const claimedBy = args.status === "human" ? args.claimedBy ?? args.actor : null;
  const reason = args.reason ?? null;

  await db
    .prepare(
      `INSERT INTO conversation_reply_states
       (conversation_id, status, claimed_by, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         status = excluded.status,
         claimed_by = excluded.claimed_by,
         reason = excluded.reason,
         updated_at = excluded.updated_at`
    )
    .bind(args.conversationId, args.status, claimedBy, reason, now, now)
    .run();

  await db
    .prepare(
      `INSERT INTO conversation_reply_state_events
       (id, conversation_id, from_status, to_status, actor, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(crypto.randomUUID(), args.conversationId, before.status, args.status, args.actor, reason, now)
    .run();

  const after = await getReplyAuthorityState(db, args.conversationId);
  if (after.status !== args.status || (after.claimed_by ?? null) !== claimedBy || (after.reason ?? null) !== reason) {
    throw new Error("reply_authority_state_readback_mismatch");
  }
  return after;
}

export const REPLY_REVIEW_DEFAULT_LIMIT = 200;
export const REPLY_REVIEW_MAX_LIMIT = 1000;
// The actionable queues stay complete: an owner must never miss a pending or
// approved-but-undelivered item because of a page cut.  Both are small.
const REPLY_REVIEW_COMPLETE_STATUSES = new Set(["pending", "approved"]);

/** Row cap for one console listing; null means the status is always returned whole. */
export function resolveReplyReviewLimit(status: string, requested: string | undefined): number | null {
  if (REPLY_REVIEW_COMPLETE_STATUSES.has(status)) return null;
  const parsed = Number.parseInt(requested ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return REPLY_REVIEW_DEFAULT_LIMIT;
  return Math.min(parsed, REPLY_REVIEW_MAX_LIMIT);
}

export async function listReplyReviewItems(
  db: D1Database,
  status = "pending",
  options: { limit?: number | null } = {}
): Promise<ReplyReviewItem[]> {
  const ownerRepliedOnly = status === "owner_replied";
  const lineRepliedOnly = status === "line_replied";
  const dbStatus = ownerRepliedOnly || lineRepliedOnly ? "pending" : status;
  const limit = options.limit != null && Number.isSafeInteger(options.limit) && options.limit > 0
    ? options.limit
    : null;
  // A capped history listing keeps the newest rows, so it is read newest first.
  const orderBy = dbStatus === "sent"
    ? "r.sent_at DESC, r.created_at DESC, r.id DESC"
    : limit !== null
      // The console's "reviewed today" panel uses decided_at. An old draft
      // rejected today must not fall behind 200 more recently created drafts.
      // Legacy rows without a decision timestamp retain their creation order.
      ? dbStatus === "rejected"
        ? "COALESCE(NULLIF(r.decided_at, ''), r.created_at) DESC, r.created_at DESC, r.id DESC"
        : "r.created_at DESC, r.id DESC"
      : "r.created_at ASC, r.id ASC";
  const internalWorkItemExclusion =
    "AND r.draft_kind NOT LIKE 'internal%' AND r.draft_kind <> 'line_oa_shadow_monitor'";
  const sentOnlyExclusion = dbStatus === "sent"
    ? `AND r.conversation_id NOT IN (${SENT_REVIEW_INTERNAL_CONVERSATION_IDS.map(() => "?").join(", ")})`
    : "";
  const ownerRepliedFilter = ownerRepliedOnly ? "AND r.draft_kind IN (?, ?)" : "";
  const lineRepliedFilter = lineRepliedOnly ? "AND r.draft_kind IN (?, ?, ?)" : "";
  // Keep only the first pending row per source message (earliest created_at,
  // then id).  This used to be a correlated NOT EXISTS per row; with no index
  // on source_message_id each probe scanned every pending row, which made the
  // owner/LINE-replied listings quadratic (2026-11-04: ~6,800 pending rows,
  // 10.8 s and 33 s on local-node, stalling /health).  One ranked pass gives the same
  // rows.  r.status is always 'pending' for these two buckets.
  const externalRepliedDedupFilter = ownerRepliedOnly || lineRepliedOnly
    ? `AND (
         r.source_message_id IS NULL
         OR r.id IN (
           SELECT first_seen.id
             FROM (
               SELECT earliest.id,
                      ROW_NUMBER() OVER (
                        PARTITION BY earliest.source_message_id
                        ORDER BY earliest.created_at, earliest.id
                      ) AS seen_rank
                 FROM reply_review_items AS earliest
                WHERE earliest.status = 'pending'
                  AND earliest.source_message_id IS NOT NULL
             ) AS first_seen
            WHERE first_seen.seen_rank = 1
         )
       )`
    : "";
  const sendablePendingFilter = !ownerRepliedOnly && !lineRepliedOnly && dbStatus === "pending"
    ? `AND r.created_at >= COALESCE(
         (SELECT value FROM app_settings WHERE key = 'reply_review_live_after'),
         ''
       )
       AND r.draft_kind NOT IN (?, ?, ?, ?, ?)`
    : "";
  const result = await db
    .prepare(
      `SELECT r.*,
              (SELECT newer.text FROM console_shadow_messages AS newer
                WHERE newer.chat_id=source_shadow.chat_id AND newer.msg_time>source_shadow.msg_time
                  AND ${unverifiedLineAiReplySql("newer")}
                ORDER BY newer.msg_time DESC, newer.id DESC LIMIT 1) AS line_ai_reply_text,
              i.payload AS customer_text,
              i.received_at AS customer_received_at,
              COALESCE(
                (
                  SELECT NULLIF(TRIM(latest.nickname), '')
                  FROM console_shadow_messages AS latest
                  WHERE latest.chat_id = source_shadow.chat_id
                    AND NULLIF(TRIM(latest.nickname), '') IS NOT NULL
                  ORDER BY latest.msg_time DESC, latest.id DESC
                  LIMIT 1
                ),
                NULLIF(TRIM(source_shadow.nickname), '')
              ) AS source_display_name,
              COALESCE(s.status, 'auto') AS conversation_status,
              s.claimed_by AS claimed_by
       FROM reply_review_items r
       LEFT JOIN there_inbox i ON i.id = r.source_message_id
       LEFT JOIN console_shadow_messages source_shadow ON source_shadow.id = r.source_message_id
       LEFT JOIN conversation_reply_states s ON s.conversation_id = r.conversation_id
       WHERE r.status = ?
       ${ownerRepliedFilter}
       ${lineRepliedFilter}
       ${externalRepliedDedupFilter}
       ${sendablePendingFilter}
       ${internalWorkItemExclusion}
       ${sentOnlyExclusion}
       ORDER BY ${orderBy}
       ${limit !== null ? `LIMIT ${limit}` : ""}`
    )
    .bind(
      dbStatus,
      ...(ownerRepliedOnly ? ["owner_manual_reply", "line_oa_manual_reply"] : []),
      ...(lineRepliedOnly ? ["line_oa_auto_reply", "line_oa_unclassified_reply", "line_oa_replied"] : []),
      ...(!ownerRepliedOnly && !lineRepliedOnly && dbStatus === "pending" ? ["owner_manual_reply", "line_oa_manual_reply", "line_oa_auto_reply", "line_oa_unclassified_reply", "line_oa_replied"] : []),
      ...(dbStatus === "sent" ? SENT_REVIEW_INTERNAL_CONVERSATION_IDS : [])
    )
    .all<ReplyReviewItem>();
  const rows = result.results ?? [];
  if (ownerRepliedOnly) return rows.map((row) => ({ ...row, status: "owner_replied" }));
  if (lineRepliedOnly) return rows.map((row) => ({ ...row, status: "line_replied" }));
  return rows.map((row) =>
    (row.status === "pending" || row.status === "approved") && !row.sent_at
      ? { ...row, draft_text: customerSystemReply(row.draft_text, row.draft_kind) }
      : row
  );
}

export async function findReplyReviewItem(db: D1Database, id: string): Promise<ReplyReviewItem | null> {
  const row = await db.prepare("SELECT * FROM reply_review_items WHERE id = ?").bind(id).first<ReplyReviewItem>();
  return row ?? null;
}

async function findActionableReplyReviewItem(db: D1Database, id: string): Promise<ReplyReviewItem | null> {
  const requested = await findReplyReviewItem(db, id);
  if (!requested) return null;
  if (requested.draft_kind === "internal_group_hold") return null;

  // The browser may still show the temporary shadow card while Codex has already
  // replaced it with the authoritative draft. Resolve that stale card to the
  // generated pending item so an owner's click never fails only because the
  // background handoff completed between page load and approval.
  if (requested.id.startsWith("shadow_review:") && requested.source_message_id?.trim()) {
    const generated = await db
      .prepare(
        `SELECT * FROM reply_review_items
         WHERE source_message_id = ?
           AND draft_kind = 'there_bridge_reply'
           AND status = 'pending'
           AND id <> ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`
      )
      .bind(requested.source_message_id, requested.id)
      .first<ReplyReviewItem>();
    if (generated) return generated;
  }

  return requested.status === "pending" ? requested : null;
}

export async function insertPendingReplyReviewDrafts(
  db: D1Database,
  items: ReplyReviewDraftInput[]
): Promise<{ inserted: number; skipped: number }> {
  let inserted = 0;
  let skipped = 0;

  for (const item of items) {
    const insertedItem = await insertPendingReviewItemIfAbsent(db, item);
    if (!insertedItem) {
      skipped += 1;
      continue;
    }
    inserted += 1;
  }

  return { inserted, skipped };
}

async function insertPendingReviewItemIfAbsent(
  db: D1Database,
  item: ReplyReviewDraftInput
): Promise<ReplyReviewItem | null> {
  item = { ...item, draftText: customerSystemReply(item.draftText, item.draftKind) };
  validateReplyText(item.draftText);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const result = await db
    .prepare(
      `INSERT INTO reply_review_items
       (id, conversation_id, source_message_id, source_text, draft_text, draft_kind, status,
        sent_at, line_status, blocked_reason, final_text, annotation, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM reply_review_items WHERE conversation_id = ? AND status = 'pending'
       )`
    )
    .bind(
      id,
      item.conversationId,
      item.sourceMessageId,
      item.sourceText,
      item.draftText,
      item.draftKind,
      now,
      now,
      item.conversationId
    )
    .run();
  if ((result.meta?.changes ?? 0) === 0) {
    return null;
  }

  const row = await readReviewItemOrThrow(db, id, "reply_review_item_readback_missing");
  if (row.draft_text !== item.draftText || row.conversation_id !== item.conversationId || row.status !== "pending") {
    throw new Error("reply_review_item_readback_mismatch");
  }
  return row;
}

export async function approveReplyReviewItem(
  db: D1Database,
  args: { id: string; actor: string; editedText?: string; annotation?: string | null }
): Promise<ReplyReviewItem> {
  const editedText = args.editedText;
  if (editedText !== undefined && !editedText.trim()) {
    throw new ReplyReviewError("edited_text_required");
  }

  const actionable = await findActionableReplyReviewItem(db, args.id);
  if (!actionable) {
    throw new ReplyReviewError("review_item_not_pending");
  }
  const customerText = customerSystemReply(editedText ?? actionable.draft_text, actionable.draft_kind);
  if (!customerText.trim()) throw new ReplyReviewError("edited_text_required");
  validateReplyText(customerText);
  const decidedAt = new Date().toISOString();
  const decision: ReviewDecision = editedText === undefined ? "send_as_is" : "send_edited";
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'approved',
           decision = ?,
           decided_by = ?,
           decided_at = ?,
           draft_text = COALESCE(?, draft_text),
           annotation = ?,
           updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .bind(decision, args.actor, decidedAt, customerText, args.annotation ?? null, decidedAt, actionable.id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) {
    throw new ReplyReviewError("review_item_not_pending");
  }

  const updated = await readReviewItemOrThrow(db, actionable.id, "review_approve_readback_missing");
  if (
    updated.status !== "approved" ||
    updated.decision !== decision ||
    updated.decided_by !== args.actor ||
    updated.annotation !== (args.annotation ?? null) ||
    updated.draft_text !== customerText
  ) {
    throw new Error("review_approve_readback_mismatch");
  }
  return updated;
}

export async function sendApprovedReplyReviewItem(
  env: Env,
  db: D1Database,
  id: string
): Promise<ReplyReviewItem> {
  const item = await findReplyReviewItem(db, id);
  if (!item || item.status !== "approved") {
    throw new ReplyReviewError("review_item_not_approved");
  }
  await assertReviewFreshForSend(db, item);
  item.draft_text = customerSystemReply(item.draft_text, item.draft_kind);
  validateReplyText(item.draft_text);

  const sentAt = new Date().toISOString();
  const claimed = await claimThenSend({
    claim: () => claimApprovedReviewItemForSend(db, id, sentAt, item.draft_text),
    send: async () => {
      const conversationId = await resolveReviewDeliveryConversationId(db, item);
      const response = await push(env, conversationId, [textMessage(item.draft_text)]);
      if (!response.ok) {
        const errorCode = await logRejectedLineResponse("line_review_push", response, id);
        throw new ReplyReviewSendError(errorCode, response.status);
      }
      return response;
    },
    complete: (response) => completeApprovedReviewItemSend(db, id, sentAt, response.status, item.draft_text),
    fail: (error) =>
      reopenPendingAfterReviewSendFailure(
        db,
        id,
        normalizeClaimSendError(error),
        error instanceof ReplyReviewSendError ? error.lineStatus : null
      ),
    completeFail: (error, response) =>
      markReviewSendFailed(db, id, normalizeClaimSendError(error), response.status)
  });
  if (!claimed.claimed) {
    throw new ReplyReviewError("review_item_not_approved");
  }
  if (!claimed.sent) {
    if (claimed.error instanceof ReplyReviewDeliveryTargetError) {
      throw new ReplyReviewError(claimed.error.code);
    }
    throw new Error(normalizeClaimSendError(claimed.error));
  }

  const updated = await readReviewItemOrThrow(db, id, "review_send_readback_missing");
  if (
    updated.status !== "sent" ||
    updated.sent_at !== sentAt ||
    updated.line_status !== claimed.value?.status ||
    updated.final_text !== item.draft_text
  ) {
    throw new Error("review_send_readback_mismatch");
  }
  await resolveSupersededShadowReviewItemsBestEffort(db, updated);
  return updated;
}

export async function decideAndSendReplyReviewItem(
  env: Env,
  db: D1Database,
  args: { id: string; actor: string; editedText?: string; annotation?: string | null }
): Promise<
  | { ok: true; item: ReplyReviewItem }
  | { ok: false; item: ReplyReviewItem; error: string; status: number }
> {
  const candidate = await findActionableReplyReviewItem(db, args.id);
  if (!candidate) {
    throw new ReplyReviewError("review_item_not_pending");
  }
  if (
    candidate.blocked_reason?.startsWith("line_manual_reply_required:") &&
    candidate.blocked_reason !== "line_manual_reply_required:profile_404"
  ) {
    throw new ReplyReviewError("line_manual_reply_required");
  }
  await assertReviewFreshForSend(db, candidate);
  if (env.LINE_RELAY_URL) {
    const conversationId = await resolveReviewDeliveryConversationId(db, candidate);
    const profileResponse = await profile(env, conversationId);
    if (!profileResponse.ok) {
      const manualRequired = profileResponse.status === 404;
      if (manualRequired) {
        const approved = await approveReplyReviewItem(db, {
          id: candidate.id,
          actor: args.actor,
          editedText: args.editedText,
          annotation: args.annotation
        });
        await queueApprovedReviewForLineOaBrowserFallback(
          db,
          approved.id,
          "profile_404",
          profileResponse.status
        );
        return {
          ok: true,
          item: await readReviewItemOrThrow(
            db,
            approved.id,
            "review_oa_fallback_queue_readback_missing"
          )
        };
      }
      const reason = manualRequired
        ? "line_manual_reply_required:profile_404"
        : `line_profile_preflight_${profileResponse.status}`;
      await blockPendingReviewItem(db, candidate.id, reason);
      return {
        ok: false,
        item: await readReviewItemOrThrow(db, candidate.id, "review_preflight_readback_missing"),
        error: reason,
        status: manualRequired ? 409 : 503
      };
    }
  }
  const approved = await approveReplyReviewItem(db, {
    id: candidate.id,
    actor: args.actor,
    editedText: args.editedText,
    annotation: args.annotation
  });
  const sentAt = new Date().toISOString();
  const claimed = await claimThenSend({
    claim: () => claimApprovedReviewItemForSend(db, candidate.id, sentAt, approved.draft_text),
    send: async () => {
      const conversationId = await resolveReviewDeliveryConversationId(db, approved);
      const response = await push(env, conversationId, [textMessage(approved.draft_text)]);
      if (!response.ok) {
        const errorCode = await logRejectedLineResponse("line_review_push", response, candidate.id);
        throw new ReplyReviewSendError(errorCode, response.status);
      }
      return response;
    },
    complete: (response) =>
      completeApprovedReviewItemSend(db, candidate.id, sentAt, response.status, approved.draft_text),
    completeFail: (error, response) =>
      markReviewSendFailed(db, candidate.id, normalizeClaimSendError(error), response.status),
    fail: (error) =>
      reopenPendingAfterReviewSendFailure(
        db,
        candidate.id,
        normalizeClaimSendError(error),
        error instanceof ReplyReviewSendError ? error.lineStatus : null
      )
  });
  if (!claimed.claimed) {
    throw new ReplyReviewError("review_item_not_approved");
  }
  const item = await readReviewItemOrThrow(db, candidate.id, "review_decide_send_readback_missing");
  if (!claimed.sent) {
    return {
      ok: false,
      item,
      error: normalizeClaimSendError(claimed.error),
      status:
        claimed.error instanceof ReplyReviewDeliveryTargetError
          ? 409
          : claimed.error instanceof ReplyReviewSendError
            ? claimed.error.lineStatus
            : 502
    };
  }
  if (
    item.status !== "sent" ||
    item.sent_at !== sentAt ||
    item.line_status !== claimed.value?.status ||
    item.final_text !== approved.draft_text
  ) {
    throw new Error("review_decide_send_readback_mismatch");
  }
  await resolveSupersededShadowReviewItemsBestEffort(db, item);
  return { ok: true, item };
}

export async function rejectReplyReviewItem(
  db: D1Database,
  args: { id: string; actor: string; annotation?: string | null }
): Promise<ReplyReviewItem> {
  const actionable = await findActionableReplyReviewItem(db, args.id);
  if (!actionable) {
    throw new ReplyReviewError("review_item_not_pending");
  }
  const decidedAt = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'rejected',
           decision = 'reject_to_human',
           decided_by = ?,
           decided_at = ?,
           annotation = ?,
           updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .bind(args.actor, decidedAt, args.annotation ?? null, decidedAt, actionable.id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) {
    throw new ReplyReviewError("review_item_not_pending");
  }

  const updated = await readReviewItemOrThrow(db, actionable.id, "review_reject_readback_missing");
  if (
    updated.status !== "rejected" ||
    updated.decision !== "reject_to_human" ||
    updated.decided_by !== args.actor ||
    updated.annotation !== (args.annotation ?? null)
  ) {
    throw new Error("review_reject_readback_mismatch");
  }
  return updated;
}

export async function sendCustomerPush(
  env: Env,
  db: D1Database,
  args: {
    conversationId: string;
    messages: LineOutboundMessage[];
    sourceMessageId?: string | null;
    sourceText?: string | null;
    draftKind: string;
    blockedReason?: string;
    recordSentDraft?: boolean;
    forceReview?: boolean;
  }
): Promise<CustomerSendOutcome> {
  const state = await getReplyAuthorityState(db, args.conversationId);
  const draftText = messagesToDraftText(args.messages);
  // Bridge-generated replies remain review-first. Direct-reply exceptions use
  // queueDirectReplyForLineOaBrowserFallback(), which preserves the OA chat ID
  // and the audited browser-fallback delivery path instead of LINE push.
  const bridgeReviewRequired = args.draftKind === "there_bridge_reply";
  const reviewRequired = args.forceReview || bridgeReviewRequired || state.status !== "auto";
  if (reviewRequired) {
    const reviewItem = await insertReviewItem(db, {
      conversationId: args.conversationId,
      sourceMessageId: args.sourceMessageId ?? null,
      sourceText: args.sourceText ?? null,
      draftText,
      draftKind: args.draftKind,
      status: "pending",
      blockedReason:
        args.blockedReason ??
        (args.forceReview || bridgeReviewRequired
          ? "owner_review_required"
          : `reply_authority_${state.status}`)
    });
    return { ok: true, sent: false, blocked: true, state, reviewItem };
  }

  let reviewItem: ReplyReviewItem | null = null;
  if (args.recordSentDraft) {
    // 對不可逆的對外動作，要先寫下「我要做這件事」，做完再更新成「已完成」，
    // 不是做完才記錄。這讓任何中途掛掉都留下可追的 sending 帳簿列。
    reviewItem = await insertReviewItem(db, {
      conversationId: args.conversationId,
      sourceMessageId: args.sourceMessageId ?? null,
      sourceText: args.sourceText ?? null,
      draftText,
      draftKind: args.draftKind,
      status: "sending"
    });
  }

  let response: Response;
  try {
    response = await push(env, args.conversationId, args.messages);
  } catch (error) {
    if (reviewItem) {
      await markReviewSendFailed(db, reviewItem.id, normalizeSendError(error), null);
      reviewItem = await readReviewItemOrThrow(db, reviewItem.id, "reply_review_failed_readback_missing");
      return { ok: true, sent: false, failed: true, reviewItem, error: normalizeSendError(error), lineStatus: null };
    }
    throw error;
  }

  if (!response.ok) {
    const error = `line_push_${response.status}`;
    if (reviewItem) {
      await markReviewSendFailed(db, reviewItem.id, error, response.status);
      reviewItem = await readReviewItemOrThrow(db, reviewItem.id, "reply_review_failed_readback_missing");
      return { ok: true, sent: false, failed: true, reviewItem, error, lineStatus: response.status };
    }
    throw new Error(error);
  }

  if (reviewItem) {
    try {
      await markReviewSent(db, reviewItem.id, draftText, response.status);
      reviewItem = await readReviewItemOrThrow(db, reviewItem.id, "reply_review_sent_readback_missing");
      await resolveSupersededShadowReviewItemsBestEffort(db, reviewItem);
    } catch (error) {
      console.error("reply_authority.sent_draft_update_failed", {
        conversationId: args.conversationId,
        sourceMessageId: args.sourceMessageId ?? null,
        reviewItemId: reviewItem.id,
        message: error instanceof Error ? error.message : "unknown error"
      });
    }
  }
  return { ok: true, sent: true, reviewItem, lineStatus: response.status };
}

export async function queueDirectReplyForLineOaBrowserFallback(
  db: D1Database,
  args: {
    conversationId: string;
    sourceMessageId: string;
    sourceText?: string | null;
    draftText: string;
    draftKind: string;
  }
): Promise<CustomerSendOutcome> {
  const state = await getReplyAuthorityState(db, args.conversationId);
  const reviewItem = await insertReviewItem(db, {
    conversationId: args.conversationId,
    sourceMessageId: args.sourceMessageId,
    sourceText: args.sourceText ?? null,
    draftText: args.draftText,
    draftKind: args.draftKind,
    status: "approved",
    blockedReason: "line_oa_browser_fallback_pending:direct_reply_allowlist"
  });
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE reply_review_items
          SET decision='send_as_is', decided_by='codex_direct_allowlist',
              decided_at=?, updated_at=?
        WHERE id=? AND status='approved' AND decision IS NULL`
    )
    .bind(now, now, reviewItem.id)
    .run();
  if (d1Changes(result) !== 1) {
    throw new ReplyReviewError("line_oa_fallback_queue_failed");
  }
  const queued = await readReviewItemOrThrow(db, reviewItem.id, "direct_reply_fallback_readback_missing");
  if (
    queued.status !== "approved" ||
    queued.decision !== "send_as_is" ||
    queued.decided_by !== "codex_direct_allowlist" ||
    queued.conversation_id !== args.conversationId
  ) {
    throw new Error("direct_reply_fallback_readback_mismatch");
  }
  return { ok: true, sent: false, blocked: true, state, reviewItem: queued };
}

export async function sendCustomerReply(
  env: Env,
  db: D1Database,
  args: {
    conversationId: string;
    replyToken: string;
    messages: LineOutboundMessage[];
    draftKind: string;
    sourceText?: string | null;
  }
): Promise<CustomerSendOutcome> {
  const state = await getReplyAuthorityState(db, args.conversationId);
  const draftText = messagesToDraftText(args.messages);
  if (state.status !== "auto") {
    const reviewItem = await insertReviewItem(db, {
      conversationId: args.conversationId,
      sourceText: args.sourceText ?? null,
      draftText,
      draftKind: args.draftKind,
      status: "pending",
      blockedReason: `reply_authority_${state.status}`
    });
    return { ok: true, sent: false, blocked: true, state, reviewItem };
  }

  const reviewItem = await insertReviewItem(db, {
    conversationId: args.conversationId,
    sourceText: args.sourceText ?? null,
    draftText,
    draftKind: args.draftKind,
    status: "sending"
  });

  let response: Response;
  try {
    response = await lineReply(env, args.replyToken, args.messages);
  } catch (error) {
    await markReviewSendFailed(db, reviewItem.id, normalizeSendError(error), null);
    const failed = await readReviewItemOrThrow(db, reviewItem.id, "reply_review_failed_readback_missing");
    return { ok: true, sent: false, failed: true, reviewItem: failed, error: normalizeSendError(error), lineStatus: null };
  }

  if (!response.ok) {
    const error = `line_customer_reply_${response.status}`;
    await markReviewSendFailed(db, reviewItem.id, error, response.status);
    const failed = await readReviewItemOrThrow(db, reviewItem.id, "reply_review_failed_readback_missing");
    return { ok: true, sent: false, failed: true, reviewItem: failed, error, lineStatus: response.status };
  }

  try {
    await markReviewSent(db, reviewItem.id, draftText, response.status);
  } catch (error) {
    console.error("reply_authority.reply_update_failed", {
      conversationId: args.conversationId,
      reviewItemId: reviewItem.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
  return { ok: true, sent: true, reviewItem, lineStatus: response.status };
}

export async function decideReplyReviewItem(
  env: Env,
  db: D1Database,
  args: {
    id: string;
    decision: ReviewDecision;
    actor: string;
    editedText?: string | null;
  }
): Promise<ReplyReviewItem> {
  const item = await findActionableReplyReviewItem(db, args.id);
  if (!item) {
    throw new ReplyReviewError("review_item_not_pending");
  }

  const decidedAt = new Date().toISOString();
  if (args.decision === "reject_to_human") {
    await setReplyAuthorityState(db, {
      conversationId: item.conversation_id,
      status: "human",
      actor: args.actor,
      claimedBy: args.actor,
      reason: "review_rejected_to_human"
    });
    await updateReviewDecision(db, item.id, {
      status: "rejected",
      decision: args.decision,
      decidedBy: args.actor,
      decidedAt,
      annotation: "review_rejected_to_human"
    });
    return readReviewItemOrThrow(db, item.id, "review_reject_readback_missing");
  }

  await assertReviewFreshForSend(db, item);

  const text = customerSystemReply(args.decision === "send_edited" ? args.editedText?.trim() ?? "" : item.draft_text, item.draft_kind);
  validateReplyText(text);
  if (!text) {
    throw new ReplyReviewError("edited_text_required");
  }

  const claimed = await claimThenSend({
    claim: () => claimReviewDecisionForSend(db, item.id, args.decision, args.actor, decidedAt, text),
    send: async () => {
      const response = await push(env, item.conversation_id, [textMessage(text)]);
      if (!response.ok) {
        const errorCode = await logRejectedLineResponse("line_review_push", response, item.id);
        throw new ReplyReviewSendError(errorCode, response.status);
      }
      return response;
    },
    complete: (response) =>
      completeClaimedReviewDecision(db, item.id, {
        status: args.decision === "send_edited" ? "edited" : "approved",
        sentAt: decidedAt,
        lineStatus: response.status,
        finalText: text
      }),
    fail: (error) =>
      reopenPendingAfterReviewSendFailure(
        db,
        item.id,
        normalizeClaimSendError(error),
        error instanceof ReplyReviewSendError ? error.lineStatus : null
      ),
    completeFail: (error, response) =>
      markReviewSendFailed(db, item.id, normalizeClaimSendError(error), response.status)
  });
  if (!claimed.claimed) {
    throw new ReplyReviewError("review_item_not_pending");
  }
  if (!claimed.sent) {
    throw new Error(normalizeClaimSendError(claimed.error));
  }

  const updated = await readReviewItemOrThrow(db, item.id, "review_send_readback_missing");
  if (updated.decided_by !== args.actor || updated.decision !== args.decision || updated.sent_at !== decidedAt) {
    throw new Error("review_decision_readback_mismatch");
  }
  return updated;
}

export async function insertReviewItem(
  db: D1Database,
  args: {
    conversationId: string;
    sourceMessageId?: string | null;
    sourceText?: string | null;
    draftText: string;
    draftKind: string;
    status: ReplyReviewItem["status"];
    blockedReason?: string | null;
    lineStatus?: number | null;
    sentAt?: string | null;
    finalText?: string | null;
    annotation?: string | null;
  }
): Promise<ReplyReviewItem> {
  if (args.status === "pending" || args.status === "approved") {
    args = { ...args, draftText: customerSystemReply(args.draftText, args.draftKind) };
    validateReplyText(args.draftText);
  }
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO reply_review_items
       (id, conversation_id, source_message_id, source_text, draft_text, draft_kind, status,
        sent_at, line_status, blocked_reason, final_text, annotation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      args.conversationId,
      args.sourceMessageId ?? null,
      args.sourceText ?? null,
      args.draftText,
      args.draftKind,
      args.status,
      args.sentAt ?? null,
      args.lineStatus ?? null,
      args.blockedReason ?? null,
      args.finalText ?? null,
      args.annotation ?? null,
      now,
      now
    )
    .run();
  const row = await readReviewItemOrThrow(db, id, "reply_review_item_readback_missing");
  if (row.draft_text !== args.draftText || row.conversation_id !== args.conversationId || row.status !== args.status) {
    throw new Error("reply_review_item_readback_mismatch");
  }
  return row;
}

async function resolveSupersededShadowReviewItemsBestEffort(
  db: D1Database,
  authoritativeItem: ReplyReviewItem
): Promise<void> {
  if (
    authoritativeItem.draft_kind !== "there_bridge_reply" ||
    !authoritativeItem.source_message_id ||
    authoritativeItem.line_status === null ||
    authoritativeItem.line_status < 200 ||
    authoritativeItem.line_status >= 300
  ) {
    return;
  }

  const resolvedAt = authoritativeItem.sent_at ?? new Date().toISOString();
  try {
    await db
      .prepare(
        `UPDATE reply_review_items
         SET status = 'sent',
             draft_kind = 'internal_shadow_superseded',
             sent_at = COALESCE(sent_at, ?),
             line_status = ?,
             blocked_reason = ?,
             final_text = NULL,
             updated_at = ?
         WHERE source_message_id = ?
           AND id <> ?
           AND status IN ('pending', 'approved')
           AND draft_kind = 'line_oa_shadow_monitor'`
      )
      .bind(
        resolvedAt,
        authoritativeItem.line_status,
        `superseded_by_review:${authoritativeItem.id}`,
        resolvedAt,
        authoritativeItem.source_message_id,
        authoritativeItem.id
      )
      .run();
  } catch (error) {
    // LINE 送達與正式工單已落帳後，清理占位稿失敗不可讓呼叫端重送客訊。
    // 待審清單的同源查詢防線仍會隱藏它，後續同源處理可再次執行此冪等更新。
    console.error("reply_authority.shadow_supersede_failed", {
      reviewItemId: authoritativeItem.id,
      sourceMessageId: authoritativeItem.source_message_id,
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
}

export async function reconcileSupersededShadowReviewItems(db: D1Database): Promise<number> {
  const updatedAt = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE reply_review_items AS shadow
       SET status = 'sent',
           draft_kind = 'internal_shadow_superseded',
           sent_at = COALESCE(
             shadow.sent_at,
             (
               SELECT sent.sent_at
                 FROM reply_review_items AS sent
                WHERE sent.source_message_id = shadow.source_message_id
                  AND sent.draft_kind = 'there_bridge_reply'
                  AND sent.status = 'sent'
                  AND sent.line_status >= 200
                  AND sent.line_status < 300
                ORDER BY sent.sent_at DESC
                LIMIT 1
             )
           ),
           line_status = (
             SELECT sent.line_status
               FROM reply_review_items AS sent
              WHERE sent.source_message_id = shadow.source_message_id
                AND sent.draft_kind = 'there_bridge_reply'
                AND sent.status = 'sent'
                AND sent.line_status >= 200
                AND sent.line_status < 300
              ORDER BY sent.sent_at DESC
              LIMIT 1
           ),
           blocked_reason = 'superseded_by_review:' || (
             SELECT sent.id
               FROM reply_review_items AS sent
              WHERE sent.source_message_id = shadow.source_message_id
                AND sent.draft_kind = 'there_bridge_reply'
                AND sent.status = 'sent'
                AND sent.line_status >= 200
                AND sent.line_status < 300
              ORDER BY sent.sent_at DESC
              LIMIT 1
           ),
           final_text = NULL,
           updated_at = ?
       WHERE shadow.status IN ('pending', 'approved')
         AND shadow.draft_kind = 'line_oa_shadow_monitor'
         AND EXISTS (
           SELECT 1
             FROM reply_review_items AS sent
            WHERE sent.source_message_id = shadow.source_message_id
              AND sent.draft_kind = 'there_bridge_reply'
              AND sent.status = 'sent'
              AND sent.line_status >= 200
              AND sent.line_status < 300
         )`
    )
    .bind(updatedAt)
    .run();
  return result.meta?.changes ?? 0;
}

export interface ReviewWorkItemHygieneReport {
  groupItemsBlocked: number;
  groupMessagesReclassified: number;
  groupInboxClosed: number;
  placeholdersSuperseded: number;
  answeredPlaceholdersSuperseded: number;
  answeredPlaceholderInboxClosed: number;
  answeredInboxClosed: number;
  staleAfterGuestFollowup: number;
  staleAfterOaReply: number;
  stuckClaimsRequeued: number;
  overduePlaceholdersMarked: number;
  legacyPlaceholdersNormalized: number;
  archivedInternalItems: number;
}

// Native AI can arrive after an allowlisted draft was queued. Preserve that
// draft, revoke only the automatic allowance, and ask the owner to review it.
async function requireOwnerReviewAfterLineAi(db: D1Database): Promise<void> {
  await db.prepare(
    `UPDATE reply_review_items AS review
        SET status='pending', draft_kind='there_bridge_reply', decision=NULL,
            decided_by=NULL, decided_at=NULL, blocked_reason='line_ai_followup_requires_review', updated_at=?
      WHERE review.status='approved' AND review.draft_kind='internal_direct_reply'
        AND review.decided_by='codex_direct_allowlist' AND review.sent_at IS NULL
        AND review.blocked_reason LIKE 'line_oa_browser_fallback_pending:%'
        AND EXISTS (
          SELECT 1 FROM console_shadow_messages AS original
          JOIN console_shadow_messages AS newer
            ON newer.chat_id=original.chat_id AND newer.msg_time>original.msg_time
          WHERE original.id=review.source_message_id AND ${unverifiedLineAiReplySql("newer")}
        )`
  ).bind(new Date().toISOString()).run();
}

/**
 * Repairs internal review work items after each successful local-node LINE import.
 * The routine is idempotent and intentionally never sends a LINE message.
 */
export async function reconcileReviewWorkItemHygiene(
  db: D1Database,
  now = new Date(),
  cleaningGroupTarget = ""
): Promise<ReviewWorkItemHygieneReport> {
  const updatedAt = now.toISOString();
  const normalizedCleaningGroupTarget = cleaningGroupTarget.trim() || "__no_cleaning_group__";
  const retryBefore = new Date(now.getTime() - 3 * 60 * 1000).toISOString();
  const overdueBefore = new Date(now.getTime() - 5 * 60 * 1000).toISOString();

  const groupItems = await db
    .prepare(
      `UPDATE reply_review_items AS review
       SET draft_kind='internal_group_hold',
           blocked_reason='group_reply_disabled',
           updated_at=?
       WHERE review.status IN ('pending','approved')
         AND review.sent_at IS NULL
         AND review.draft_kind IN ('line_oa_shadow_monitor','there_bridge_reply','internal_direct_reply')
         AND (
           review.conversation_id=?
           OR
           EXISTS (
             SELECT 1 FROM console_shadow_messages AS source
              WHERE source.id=review.source_message_id
                AND COALESCE(source.nickname, '') LIKE '%民宿房務%'
           )
         )`
    )
    .bind(updatedAt, normalizedCleaningGroupTarget)
    .run();

  const groupInbox = await db
    .prepare(
      `UPDATE there_inbox
       SET source_type='group', last_error='group_reply_disabled', updated_at=?
       WHERE status IN ('pending','paused_skip') AND source_type='user'
         AND (
           target=?
           OR EXISTS (
             SELECT 1 FROM console_shadow_messages AS source
              WHERE source.id=there_inbox.id
                AND COALESCE(source.nickname, '') LIKE '%民宿房務%'
           )
         )`
    )
    .bind(updatedAt, normalizedCleaningGroupTarget)
    .run();

  // Correct historical inbound classification without changing direction, text,
  // timestamps, source identifiers or any owner decisions.
  const groupMessages = await db
    .prepare(
      `UPDATE console_shadow_messages SET sender_class='unclassified'
       WHERE direction='guest' AND sender_class='guest'
         AND (chat_id=? OR chat_id IN (
           SELECT DISTINCT source.chat_id FROM console_shadow_messages AS source
           WHERE COALESCE(source.nickname, '') LIKE '%民宿房務%'
              OR COALESCE(source.nickname, '') LIKE '%房務群%'
         ) OR chat_id IN (
           SELECT conversation_id FROM reply_review_items WHERE draft_kind='internal_group_hold'
         ))`
    )
    .bind(normalizedCleaningGroupTarget)
    .run();

  await requireOwnerReviewAfterLineAi(db);

  const placeholders = await db
    .prepare(
      `UPDATE reply_review_items AS shadow
       SET status='rejected',
           draft_kind='internal_shadow_superseded',
           sent_at=NULL,
           line_status=NULL,
           blocked_reason='superseded_by_review:' || (
             SELECT generated.id
               FROM reply_review_items AS generated
              WHERE generated.source_message_id=shadow.source_message_id
                AND generated.draft_kind='there_bridge_reply'
                AND generated.id<>shadow.id
              ORDER BY generated.created_at DESC, generated.id DESC
              LIMIT 1
           ),
           final_text=NULL,
           updated_at=?
       WHERE shadow.status IN ('pending','approved')
         AND shadow.draft_kind='line_oa_shadow_monitor'
         AND EXISTS (
           SELECT 1 FROM reply_review_items AS generated
            WHERE generated.source_message_id=shadow.source_message_id
              AND generated.draft_kind='there_bridge_reply'
              AND generated.id<>shadow.id
         )`
    )
    .bind(updatedAt)
    .run();

  const answeredPlaceholders = await db
    .prepare(
      `UPDATE reply_review_items AS shadow
       SET status='rejected',
           draft_kind='internal_shadow_superseded',
           sent_at=NULL,
           line_status=NULL,
           blocked_reason='shadow_freshness_blocked:oa_replied_after_inbound',
           final_text=NULL,
           updated_at=?
       WHERE shadow.status IN ('pending','approved')
         AND shadow.draft_kind='line_oa_shadow_monitor'
         AND EXISTS (
           SELECT 1
             FROM console_shadow_messages AS original
             JOIN console_shadow_messages AS newer
               ON newer.chat_id=original.chat_id
              AND newer.msg_time>original.msg_time
              AND newer.direction='oa'
              AND COALESCE(newer.text, '')<>?
                  AND NOT ${unverifiedLineAiReplySql("newer")}
            WHERE original.id=shadow.source_message_id
              AND original.direction='guest'
         )`
    )
    .bind(updatedAt, FAST_TEXT_ACK)
    .run();

  const answeredPlaceholderInbox = await db
    .prepare(
      `UPDATE there_inbox AS inbox
       SET status='done',
           last_error='shadow_freshness_blocked:oa_replied_after_inbound',
           updated_at=?
       WHERE inbox.status='pending'
         AND EXISTS (
           SELECT 1 FROM reply_review_items AS shadow
            WHERE shadow.source_message_id=inbox.id
              AND shadow.draft_kind='internal_shadow_superseded'
              AND shadow.blocked_reason='shadow_freshness_blocked:oa_replied_after_inbound'
         )`
    )
    .bind(updatedAt)
    .run();

  // Legacy inbox rows can predate placeholder creation. They are just as
  // safely closed when the LINE ledger proves that OA replied afterward.
  const answeredInbox = await db
    .prepare(
      `UPDATE there_inbox AS inbox
       SET status='done',
           last_error='shadow_freshness_blocked:oa_replied_after_inbound',
           updated_at=?
       WHERE inbox.status='pending'
         AND EXISTS (
           SELECT 1
             FROM console_shadow_messages AS original
             JOIN console_shadow_messages AS newer
               ON newer.chat_id=original.chat_id
              AND newer.msg_time>original.msg_time
              AND newer.direction='oa'
              AND COALESCE(newer.text, '')<>?
                  AND NOT ${unverifiedLineAiReplySql("newer")}
            WHERE original.id=inbox.id
              AND original.direction='guest'
         )`
    )
    .bind(updatedAt, FAST_TEXT_ACK)
    .run();

  const staleAfterGuest = await db
    .prepare(
      `UPDATE reply_review_items AS review
       SET status='rejected',
           draft_kind=CASE
             WHEN review.draft_kind='internal_direct_reply' THEN 'internal_direct_superseded'
             ELSE 'internal_review_superseded'
           END,
           sent_at=NULL,
           line_status=NULL,
           blocked_reason='review_freshness_blocked:guest_followup_after_inbound',
           final_text=NULL,
           updated_at=?
       WHERE review.status IN ('pending','approved')
         AND review.draft_kind IN ('there_bridge_reply','internal_direct_reply')
         AND EXISTS (
           SELECT 1
             FROM console_shadow_messages AS original
             JOIN console_shadow_messages AS newer
               ON newer.chat_id=original.chat_id
              AND newer.msg_time>original.msg_time
              AND newer.direction='guest'
            WHERE original.id=review.source_message_id
              AND original.direction='guest'
         )`
    )
    .bind(updatedAt)
    .run();

  const staleAfterOa = await db
    .prepare(
      `UPDATE reply_review_items AS review
       SET status='rejected',
           draft_kind=CASE
             WHEN review.draft_kind='internal_direct_reply' THEN 'internal_direct_superseded'
             ELSE 'internal_review_superseded'
           END,
           sent_at=NULL,
           line_status=NULL,
           blocked_reason='review_freshness_blocked:oa_replied_after_inbound',
           final_text=NULL,
           updated_at=?
       WHERE review.status IN ('pending','approved')
         AND review.draft_kind IN ('there_bridge_reply','internal_direct_reply')
         AND EXISTS (
           SELECT 1
             FROM console_shadow_messages AS original
             JOIN console_shadow_messages AS newer
               ON newer.chat_id=original.chat_id
              AND newer.msg_time>original.msg_time
              AND newer.direction='oa'
              AND COALESCE(newer.text, '')<>?
                  AND NOT ${unverifiedLineAiReplySql("newer")}
            WHERE original.id=review.source_message_id
              AND original.direction='guest'
         )`
    )
    .bind(updatedAt, FAST_TEXT_ACK)
    .run();

  const stuckClaims = await db
    .prepare(
      `UPDATE there_inbox AS inbox
       SET status='pending',
           attempts=attempts+1,
           last_error='placeholder_generation_retry',
           updated_at=?
       WHERE inbox.status='done'
         AND inbox.last_error='bridge_reply_claimed'
         AND inbox.attempts=0
         AND inbox.updated_at<=?
         AND EXISTS (
           SELECT 1 FROM reply_review_items AS shadow
            WHERE shadow.source_message_id=inbox.id
              AND shadow.status='pending'
              AND shadow.draft_kind='line_oa_shadow_monitor'
         )
         AND NOT EXISTS (
           SELECT 1 FROM reply_review_items AS generated
            WHERE generated.source_message_id=inbox.id
              AND generated.draft_kind='there_bridge_reply'
         )`
    )
    .bind(updatedAt, retryBefore)
    .run();

  const overdue = await db
    .prepare(
      `UPDATE reply_review_items AS shadow
       SET blocked_reason='internal_generation_overdue', updated_at=?
       WHERE shadow.status='pending'
         AND shadow.draft_kind='line_oa_shadow_monitor'
         AND shadow.created_at<=?
         AND COALESCE(shadow.blocked_reason, '')<>'internal_generation_overdue'
         AND NOT EXISTS (
           SELECT 1 FROM reply_review_items AS generated
            WHERE generated.source_message_id=shadow.source_message_id
              AND generated.draft_kind='there_bridge_reply'
         )`
    )
    .bind(updatedAt, overdueBefore)
    .run();

  // Historical placeholder rows may already have been labelled rejected by
  // the old UI. They remain audit records, but are technical work items rather
  // than owner decisions and must never appear as "已批不可".
  const legacyPlaceholders = await db
    .prepare(
      `UPDATE reply_review_items
       SET draft_kind='internal_shadow_superseded',
           blocked_reason=COALESCE(blocked_reason, 'legacy_shadow_placeholder'),
           final_text=NULL,
           updated_at=?
       WHERE status='rejected' AND draft_kind='line_oa_shadow_monitor'`
    )
    .bind(updatedAt)
    .run();

  const archivedInternalItems = await archiveOldInternalReviewItems(db, now);
  return {
    groupItemsBlocked: d1Changes(groupItems) ?? 0,
    groupMessagesReclassified: d1Changes(groupMessages) ?? 0,
    groupInboxClosed: d1Changes(groupInbox) ?? 0,
    placeholdersSuperseded: d1Changes(placeholders) ?? 0,
    answeredPlaceholdersSuperseded: d1Changes(answeredPlaceholders) ?? 0,
    answeredPlaceholderInboxClosed: d1Changes(answeredPlaceholderInbox) ?? 0,
    answeredInboxClosed: d1Changes(answeredInbox) ?? 0,
    staleAfterGuestFollowup: d1Changes(staleAfterGuest) ?? 0,
    staleAfterOaReply: d1Changes(staleAfterOa) ?? 0,
    stuckClaimsRequeued: d1Changes(stuckClaims) ?? 0,
    overduePlaceholdersMarked: d1Changes(overdue) ?? 0,
    legacyPlaceholdersNormalized: d1Changes(legacyPlaceholders) ?? 0,
    archivedInternalItems
  };
}

async function archiveOldInternalReviewItems(db: D1Database, now: Date): Promise<number> {
  const archiveDay = now.toISOString().slice(0, 10);
  const settingKey = "internal_review_archive_day";
  const lastArchive = await db
    .prepare("SELECT value FROM app_settings WHERE key=?")
    .bind(settingKey)
    .first<{ value: string }>();
  if (lastArchive?.value === archiveDay) return 0;

  const archivedAt = now.toISOString();
  const cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const resetId = `internal-review-daily-${archiveDay}`;
  const results = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO reply_review_items_archive (
         reset_id, archived_at, id, conversation_id, source_message_id, source_text,
         draft_text, draft_kind, status, decision, decided_by, decided_at, sent_at,
         line_status, blocked_reason, final_text, annotation, created_at, updated_at
       )
       SELECT ?, ?, id, conversation_id, source_message_id, source_text,
              draft_text, draft_kind, status, decision, decided_by, decided_at, sent_at,
              line_status, blocked_reason, final_text, annotation, created_at, updated_at
         FROM reply_review_items
        WHERE draft_kind LIKE 'internal%' AND draft_kind<>'internal_group_hold' AND updated_at<=?`
    ).bind(resetId, archivedAt, cutoff),
    db.prepare(
      `DELETE FROM reply_review_items
        WHERE draft_kind LIKE 'internal%'
          AND draft_kind<>'internal_group_hold'
          AND updated_at<=?
          AND EXISTS (
            SELECT 1 FROM reply_review_items_archive AS archived
             WHERE archived.reset_id=? AND archived.id=reply_review_items.id
          )`
    ).bind(cutoff, resetId),
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
    ).bind(settingKey, archiveDay, archivedAt)
  ]);
  return d1Changes(results[0]) ?? 0;
}

async function claimReviewDecisionForSend(
  db: D1Database,
  id: string,
  decision: ReviewDecision,
  decidedBy: string,
  decidedAt: string,
  draftText: string
): Promise<D1Result> {
  return db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'sending',
           decision = ?,
           decided_by = ?,
           decided_at = ?,
           draft_text = ?,
           final_text = NULL,
           annotation = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .bind(decision, decidedBy, decidedAt, draftText, decidedAt, id)
    .run();
}

async function claimApprovedReviewItemForSend(db: D1Database, id: string, updatedAt: string, draftText: string): Promise<D1Result> {
  return db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'sending',
           draft_text = ?, updated_at = ?
       WHERE id = ? AND status = 'approved'`
    )
    .bind(draftText, updatedAt, id)
    .run();
}

async function completeApprovedReviewItemSend(
  db: D1Database,
  id: string,
  sentAt: string,
  lineStatus: number,
  finalText: string
): Promise<void> {
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'sent',
           sent_at = ?,
           line_status = ?,
           final_text = ?,
           blocked_reason = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'sending'`
    )
    .bind(sentAt, lineStatus, finalText, sentAt, id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) {
    throw new Error("review_send_completion_not_claimed");
  }
}

async function completeClaimedReviewDecision(
  db: D1Database,
  id: string,
  args: {
    status: ReplyReviewItem["status"];
    sentAt: string;
    lineStatus: number;
    finalText: string;
  }
): Promise<void> {
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET status = ?,
           sent_at = ?,
           line_status = ?,
           final_text = ?,
           blocked_reason = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'sending'`
    )
    .bind(args.status, args.sentAt, args.lineStatus, args.finalText, args.sentAt, id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) {
    throw new Error("review_decision_completion_not_claimed");
  }
}

async function updateReviewDecision(
  db: D1Database,
  id: string,
  args: {
    status: ReplyReviewItem["status"];
    decision: ReviewDecision;
    decidedBy: string;
    decidedAt: string;
    sentAt?: string | null;
    lineStatus?: number | null;
    draftText?: string;
    finalText?: string | null;
    annotation?: string | null;
  }
): Promise<void> {
  await db
    .prepare(
      `UPDATE reply_review_items
       SET status = ?, decision = ?, decided_by = ?, decided_at = ?,
           sent_at = COALESCE(?, sent_at),
           line_status = COALESCE(?, line_status),
           draft_text = COALESCE(?, draft_text),
           final_text = ?,
           annotation = COALESCE(?, annotation),
           updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
    .bind(
      args.status,
      args.decision,
      args.decidedBy,
      args.decidedAt,
      args.sentAt ?? null,
      args.lineStatus ?? null,
      args.draftText ?? null,
      args.finalText ?? null,
      args.annotation ?? null,
      args.decidedAt,
      id
    )
    .run();
}

async function markReviewSent(db: D1Database, id: string, finalText: string, lineStatus: number): Promise<void> {
  const sentAt = new Date().toISOString();
  await db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'sent',
           sent_at = ?,
           line_status = ?,
           final_text = ?,
           blocked_reason = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'sending'`
    )
    .bind(sentAt, lineStatus, finalText, sentAt, id)
    .run();
}

async function markReviewSendFailed(
  db: D1Database,
  id: string,
  reason: string,
  lineStatus: number | null
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE reply_review_items
       SET status = 'failed',
           line_status = COALESCE(?, line_status),
           blocked_reason = ?,
           final_text = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'sending'`
    )
    .bind(lineStatus, reason.slice(0, 300), now, id)
    .run();
}

async function reopenPendingAfterReviewSendFailure(
  db: D1Database,
  id: string,
  reason: string,
  lineStatus: number | null
): Promise<void> {
  const now = new Date().toISOString();
  const blockedReason = lineStatus === 400
    ? "line_manual_reply_required:push_400"
    : reason;
  await db
    .prepare(
      `UPDATE reply_review_items
       SET blocked_reason = ?,
           line_status = COALESCE(?, line_status),
           status = 'pending',
           final_text = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'sending'`
    )
    .bind(blockedReason.slice(0, 300), lineStatus, now, id)
    .run();
}

async function blockPendingReviewItem(db: D1Database, id: string, reason: string): Promise<void> {
  await db.prepare(
    `UPDATE reply_review_items
        SET blocked_reason=?, final_text=NULL, updated_at=?
      WHERE id=? AND status='pending'`
  ).bind(reason.slice(0, 300), new Date().toISOString(), id).run();
}

async function queueApprovedReviewForLineOaBrowserFallback(
  db: D1Database,
  id: string,
  reason: string,
  lineStatus: number | null
): Promise<void> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET blocked_reason=?, line_status=COALESCE(?, line_status),
           final_text=NULL, updated_at=?
       WHERE id=? AND status='approved'`
    )
    .bind(`line_oa_browser_fallback_pending:${reason}`.slice(0, 300), lineStatus, now, id)
    .run();
  if (d1Changes(result) !== 1) {
    throw new ReplyReviewError("line_oa_fallback_queue_failed");
  }
}

async function reconcileLineOaBrowserFallbackReceipts(db: D1Database): Promise<void> {
  const stuck = await db
    .prepare(
      `SELECT r.id, r.source_message_id, r.draft_text
         FROM reply_review_items AS r
        WHERE (
          (r.status='sending' AND r.blocked_reason='line_oa_browser_fallback_claimed')
          OR
          (r.status='approved' AND r.blocked_reason LIKE 'line_oa_browser_fallback_uncertain:%')
        )
        ORDER BY r.updated_at ASC
        LIMIT 20`
    )
    .all<{ id: string; source_message_id: string | null; draft_text: string }>();

  for (const item of stuck.results ?? []) {
    if (!item.source_message_id || !item.draft_text) continue;
    const receipt = await db
      .prepare(
        `SELECT newer.id, newer.msg_time
           FROM console_shadow_messages AS original
           JOIN console_shadow_messages AS newer
             ON newer.chat_id=original.chat_id
            AND newer.direction='oa'
            AND newer.msg_time>original.msg_time
            AND COALESCE(newer.text, '')=?
            AND COALESCE(newer.biz_id, '') NOT IN ('__LLM_RESPONSE','__AUTO_RESPONSE')
          WHERE original.id=?
          ORDER BY newer.msg_time ASC, newer.id ASC
          LIMIT 1`
      )
      .bind(item.draft_text, item.source_message_id)
      .first<{ id: string; msg_time: string }>();
    if (!receipt) continue;

    const now = new Date().toISOString();
    await db
      .prepare(
        `UPDATE reply_review_items
            SET status='sent', sent_at=?, line_status=200,
                blocked_reason=?, final_text=draft_text, updated_at=?
          WHERE id=? AND (
            (status='sending' AND blocked_reason='line_oa_browser_fallback_claimed')
            OR
            (status='approved' AND blocked_reason LIKE 'line_oa_browser_fallback_uncertain:%')
          )`
      )
      .bind(
        receipt.msg_time,
        `line_oa_browser_fallback_reconciled:${receipt.id}`.slice(0, 300),
        now,
        item.id
      )
      .run();
  }
}

export async function claimLineOaBrowserFallbackReviewItem(db: D1Database): Promise<ReplyReviewItem | null> {
  // A browser send can succeed while its completion callback is interrupted.
  // Reconcile an exact OA echo before claiming any new work so the text is
  // never sent twice on the next scheduled scan.
  await reconcileLineOaBrowserFallbackReceipts(db);
  await requireOwnerReviewAfterLineAi(db);
  const candidate = await db
    .prepare(
      `SELECT r.* FROM reply_review_items AS r
       LEFT JOIN console_shadow_messages AS original ON original.id=r.source_message_id
       WHERE r.status='approved'
         AND (
           r.blocked_reason LIKE 'line_oa_browser_fallback_pending:%'
           OR (
           r.blocked_reason LIKE 'line_oa_browser_fallback_retry:%'
             AND datetime(r.updated_at) <= datetime('now', '-2 minutes')
           )
         )
         AND r.decision IN ('send_as_is','send_edited')
         AND original.id IS NOT NULL
         AND r.created_at >= COALESCE(
           (SELECT value FROM app_settings WHERE key='reply_review_live_after'),
           ''
         )
         AND NOT EXISTS (
           SELECT 1 FROM console_shadow_messages AS newer
            WHERE newer.chat_id=original.chat_id
              AND newer.msg_time>original.msg_time
              AND (
                newer.direction='guest'
                OR (newer.direction='oa' AND COALESCE(newer.text, '')<>?
                  AND NOT (r.draft_kind='there_bridge_reply' AND ${unverifiedLineAiReplySql("newer")}))
              )
         )
       ORDER BY COALESCE(r.decided_at, r.updated_at) ASC, r.id ASC
       LIMIT 1`
    )
    .bind(FAST_TEXT_ACK)
    .first<ReplyReviewItem>();
  if (!candidate) return null;
  const customerText = customerSystemReply(candidate.draft_text, candidate.draft_kind);
  validateReplyText(customerText);

  const now = new Date().toISOString();
  const claimed = await db
    .prepare(
      `UPDATE reply_review_items
       SET status='sending', blocked_reason='line_oa_browser_fallback_claimed', draft_text=?, updated_at=?
       WHERE id=? AND status='approved' AND blocked_reason=?`
    )
    .bind(customerText, now, candidate.id, candidate.blocked_reason)
    .run();
  if (d1Changes(claimed) !== 1) return null;
  return readReviewItemOrThrow(db, candidate.id, "line_oa_fallback_claim_readback_failed");
}

export async function completeLineOaBrowserFallbackReviewItem(
  db: D1Database,
  id: string,
  receipt: string
): Promise<ReplyReviewItem> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET status='sent', sent_at=?, line_status=200,
           blocked_reason=?, final_text=draft_text, updated_at=?
       WHERE id=? AND status='sending' AND blocked_reason='line_oa_browser_fallback_claimed'`
    )
    .bind(now, `line_oa_browser_fallback_sent:${receipt}`.slice(0, 300), now, id)
    .run();
  if (d1Changes(result) !== 1) {
    throw new ReplyReviewError("line_oa_fallback_not_claimed");
  }
  return readReviewItemOrThrow(db, id, "line_oa_fallback_complete_readback_failed");
}

export async function failLineOaBrowserFallbackReviewItem(
  db: D1Database,
  id: string,
  reason: string
): Promise<ReplyReviewItem> {
  const now = new Date().toISOString();
  if (reason === "preflight_ai_reply_requires_review") {
    const result = await db.prepare(
      `UPDATE reply_review_items SET status='pending', draft_kind='there_bridge_reply',
          decision=NULL, decided_by=NULL, decided_at=NULL,
          blocked_reason='line_ai_followup_requires_review', updated_at=?
        WHERE id=? AND status='sending' AND draft_kind='internal_direct_reply'
          AND decided_by='codex_direct_allowlist'
          AND blocked_reason='line_oa_browser_fallback_claimed'`
    ).bind(now, id).run();
    if (d1Changes(result) !== 1) throw new ReplyReviewError("line_oa_fallback_not_claimed");
    return readReviewItemOrThrow(db, id, "line_ai_followup_review_readback_failed");
  }
  const failureClass = classifyLineOaBrowserFallbackFailure(reason);
  const blockedReason = failureClass === "uncertain"
    ? `line_oa_browser_fallback_uncertain:${reason}`
    : failureClass === "superseded"
      ? `review_freshness_blocked:${reason.replace(/^preflight_stale:/, "")}`
      : `line_oa_browser_fallback_retry:${reason}`;
  const result = await db
    .prepare(
      `UPDATE reply_review_items
       SET status=?,
           draft_kind=CASE
             WHEN ?='superseded' AND draft_kind='internal_direct_reply' THEN 'internal_direct_superseded'
             WHEN ?='superseded' THEN 'internal_review_superseded'
             ELSE draft_kind
           END,
           blocked_reason=?, final_text=NULL, updated_at=?
       WHERE id=? AND status='sending' AND blocked_reason='line_oa_browser_fallback_claimed'`
    )
    .bind(
      failureClass === "superseded" ? "rejected" : "approved",
      failureClass,
      failureClass,
      blockedReason.slice(0, 300),
      now,
      id
    )
    .run();
  if (d1Changes(result) !== 1) {
    throw new ReplyReviewError("line_oa_fallback_not_claimed");
  }
  return readReviewItemOrThrow(db, id, "line_oa_fallback_fail_readback_failed");
}

export function classifyLineOaBrowserFallbackFailure(reason: string): "retry" | "uncertain" | "superseded" {
  // A timeout/disconnect after the browser started the send operation may mean
  // LINE accepted the text while local-node lost the acknowledgement. Never retry
  // such a delivery until a later OA scan proves whether the exact echo exists.
  if (reason.startsWith("preflight_stale:")) return "superseded";
  return reason.startsWith("delivery_uncertain:") ? "uncertain" : "retry";
}

async function resolveReviewDeliveryConversationId(
  db: D1Database,
  item: ReplyReviewItem
): Promise<string> {
  if (!item.id.startsWith("shadow_review:")) {
    return item.conversation_id;
  }

  const sourceMessageId = item.source_message_id?.trim();
  if (!sourceMessageId) {
    throw new ReplyReviewDeliveryTargetError("shadow_delivery_target_unresolved");
  }

  const source = await db
    .prepare("SELECT target FROM there_inbox WHERE id = ? AND source_type = 'user'")
    .bind(sourceMessageId)
    .first<{ target: string | null }>();
  const conversationId = source?.target?.trim();
  if (!conversationId) {
    throw new ReplyReviewDeliveryTargetError("shadow_delivery_target_unresolved");
  }
  return conversationId;
}

async function readReviewItemOrThrow(db: D1Database, id: string, error: string): Promise<ReplyReviewItem> {
  const row = await findReplyReviewItem(db, id);
  if (!row) {
    throw new Error(error);
  }
  return row;
}

const EXTERNAL_REPLY_DRAFT_KINDS = new Set([
  "owner_manual_reply",
  "line_oa_manual_reply",
  "line_oa_auto_reply",
  "line_oa_unclassified_reply",
  "line_oa_replied"
]);

type ReviewFreshness =
  | { ok: true }
  | { ok: false; unavailable: true; reason: string }
  | { ok: false; unavailable: false; reason: string };

async function assertReviewFreshForSend(db: D1Database, item: ReplyReviewItem): Promise<void> {
  // Held operational groups must not be sent, rejected or rewritten by freshness cleanup.
  if (item.draft_kind === "internal_group_hold") throw new ReplyReviewError("review_item_not_pending");
  const freshness = await checkReviewFreshness(db, item);
  if (freshness.ok) return;

  if (freshness.unavailable) {
    await markReviewFreshnessBlocked(db, item.id, `review_freshness_unavailable:${freshness.reason}`);
    throw new ReplyReviewError("review_freshness_unavailable");
  }

  await markReviewSupersededBeforeSend(db, item.id, freshness.reason);
  throw new ReplyReviewError("review_already_answered");
}

async function checkReviewFreshness(db: D1Database, item: ReplyReviewItem): Promise<ReviewFreshness> {
  if (item.draft_kind.startsWith("internal") || EXTERNAL_REPLY_DRAFT_KINDS.has(item.draft_kind)) {
    return { ok: false, unavailable: false, reason: "external_reply_already_recorded" };
  }
  if (
    (item.draft_kind !== "there_bridge_reply" && item.draft_kind !== "line_oa_shadow_monitor") ||
    !item.source_message_id?.trim()
  ) {
    return { ok: true };
  }

  try {
    const latest = await db
      .prepare("SELECT run_at FROM console_shadow_scans WHERE ok=1 ORDER BY run_at DESC LIMIT 1")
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
      .bind(item.source_message_id)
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
    if (!newer) return { ok: true };
    return {
      ok: false,
      unavailable: false,
      reason: newer.direction === "guest" ? "guest_followup_after_inbound" : "oa_replied_after_inbound"
    };
  } catch (error) {
    console.error("reply_authority.review_freshness_check_failed", {
      reviewItemId: item.id,
      message: error instanceof Error ? error.message : "unknown_error"
    });
    return { ok: false, unavailable: true, reason: "shadow_query_failed" };
  }
}

async function markReviewSupersededBeforeSend(db: D1Database, id: string, reason: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE reply_review_items
       SET status='rejected',
           draft_kind='internal_review_superseded',
           sent_at=NULL,
           line_status=NULL,
           blocked_reason=?,
           updated_at=?
       WHERE id=? AND status IN ('pending','approved')`
    )
    .bind(`review_freshness_blocked:${reason}`.slice(0, 300), now, id)
    .run();
}

async function markReviewFreshnessBlocked(db: D1Database, id: string, reason: string): Promise<void> {
  await db
    .prepare(
      `UPDATE reply_review_items SET blocked_reason=?, updated_at=?
       WHERE id=? AND status IN ('pending','approved')`
    )
    .bind(reason.slice(0, 300), new Date().toISOString(), id)
    .run();
}

function messagesToDraftText(messages: LineOutboundMessage[]): string {
  return messages.map((message) => message.text).join("\n");
}

function normalizeSendError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown_error";
}

async function logRejectedLineResponse(prefix: string, response: Response, reviewItemId: string): Promise<string> {
  let upstreamBody = "";
  try {
    upstreamBody = (await response.clone().text()).slice(0, 500);
  } catch {
    upstreamBody = "response_body_unavailable";
  }
  console.warn("reply_authority.line_delivery_rejected", {
    reviewItemId,
    status: response.status,
    upstreamBody
  });
  return `${prefix}_${response.status}`;
}

export class ReplyReviewError extends Error {
  constructor(
    public readonly code:
      | "review_item_not_pending"
      | "review_item_not_approved"
      | "edited_text_required"
      | "reply_text_too_long"
      | "shadow_delivery_target_unresolved"
      | "review_already_answered"
      | "review_freshness_unavailable"
      | "line_manual_reply_required"
      | "line_oa_fallback_queue_failed"
      | "line_oa_fallback_not_claimed"
  ) {
    super(code);
  }
}

class ReplyReviewDeliveryTargetError extends Error {
  constructor(public readonly code: "shadow_delivery_target_unresolved") {
    super(code);
  }
}

class ReplyReviewSendError extends Error {
  constructor(
    message: string,
    public readonly lineStatus: number
  ) {
    super(message);
  }
}
