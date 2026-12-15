import type { Env } from "./config";
import { guestOnlyExclusionSql, isExcludedFromGuestTreatment } from "./internalIdentities";
import { textMessage } from "./line/client";
import type { LineMessageEvent } from "./line/router";
import { recordNotificationNotConfigured, sendReliableNotificationPush } from "./notifications";

export interface DraftInquiryRow {
  id: string;
  line_user_id: string;
  text: string;
  matched_keyword: string;
  created_at: string;
  status: "pending" | "handled" | "closed";
}

export type CloseDraftInquiryResult =
  | { ok: true; closed_id: string }
  | { ok: false; code: "invalid_id"; message: string }
  | { ok: false; code: "draft_inquiry_not_found"; message: string }
  | { ok: false; code: "draft_inquiry_ambiguous"; message: string; match_count: number }
  | { ok: false; code: "draft_inquiry_not_pending"; message: string; id: string; status: DraftInquiryRow["status"] };

export type DraftInquiryTriggerKind =
  | "draft_inquiry_created"
  | "draft_inquiry_duplicate"
  | "draft_inquiry_manager_not_configured"
  | "draft_inquiry_push_failed";

export interface DraftInquiryTriggerResult {
  handled: true;
  kind: DraftInquiryTriggerKind;
  draft: DraftInquiryRow;
}

const duplicateWindowMillis = 10 * 60 * 1000;
const notificationKind = "draft_inquiry";
const intentMatchers: Array<{ keyword: string; pattern: RegExp }> = [
  { keyword: "訂房", pattern: /訂房/ },
  { keyword: "包棟", pattern: /包棟/ },
  { keyword: "有房", pattern: /有房/ },
  { keyword: "幾人", pattern: /幾人/ },
  {
    keyword: "入住+日期",
    pattern: /入住[^。\n\r]{0,12}(?:\d{1,2}\/\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*日)/
  }
];

export async function tryCreateDraftInquiryFromUserText(
  event: LineMessageEvent,
  env: Env,
  now = new Date()
): Promise<DraftInquiryTriggerResult | null> {
  if (event.source?.type !== "user" || !env.DB || event.message.type !== "text" || !("text" in event.message)) {
    return null;
  }

  const text = event.message.text;
  const matchedKeyword = matchDraftInquiryKeyword(text);
  if (!matchedKeyword) {
    return null;
  }

  const lineUserId = event.source.userId?.trim();
  if (!lineUserId) {
    return null;
  }

  if (await isExcludedFromGuestTreatment(env.DB, lineUserId)) {
    console.log("draft_inquiry.internal_identity.skipped", { lineUserId });
    return null;
  }

  const duplicate = await findRecentDraftInquiry(env.DB, lineUserId, text, now);
  if (duplicate) {
    return {
      handled: true,
      kind: "draft_inquiry_duplicate",
      draft: duplicate
    };
  }

  const draft = await createDraftInquiry(env.DB, {
    lineUserId,
    text,
    matchedKeyword,
    createdAt: now.toISOString()
  });
  const pushStatus = await pushManagerDraftInquiryReminder(env, draft);

  return {
    handled: true,
    kind: pushStatus,
    draft
  };
}

export function matchDraftInquiryKeyword(text: string): string | null {
  for (const matcher of intentMatchers) {
    if (matcher.pattern.test(text)) {
      return matcher.keyword;
    }
  }
  return null;
}

export async function listDraftInquiries(db: D1Database, status: string): Promise<DraftInquiryRow[]> {
  const exclusion = await guestOnlyExclusionSql(db, "line_user_id");
  const result = await db
    .prepare(
      `SELECT * FROM draft_inquiries
       WHERE status = ?
       ${exclusion.sql}
       ORDER BY created_at DESC`
    )
    .bind(status, ...exclusion.values)
    .all<DraftInquiryRow>();
  return result.results ?? [];
}

export async function closeDraftInquiryByCode(
  db: D1Database,
  code: string,
  options: { minPrefixLength?: number } = {}
): Promise<CloseDraftInquiryResult> {
  const normalized = code.trim().toLowerCase();
  const minPrefixLength = options.minPrefixLength ?? 8;
  if (normalized.length < minPrefixLength || !/^[a-z0-9-]+$/.test(normalized)) {
    return {
      ok: false,
      code: "invalid_id",
      message: `id must be a full id or at least ${minPrefixLength} characters`
    };
  }

  const result = await db
    .prepare(
      `SELECT * FROM draft_inquiries
       WHERE LOWER(id) LIKE ?
       ORDER BY id ASC`
    )
    .bind(`${normalized}%`)
    .all<DraftInquiryRow>();
  const matches = result.results ?? [];

  if (matches.length === 0) {
    return { ok: false, code: "draft_inquiry_not_found", message: "draft inquiry not found" };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      code: "draft_inquiry_ambiguous",
      message: "draft inquiry id prefix matched multiple rows",
      match_count: matches.length
    };
  }

  const row = matches[0];
  if (row.status !== "pending") {
    return {
      ok: false,
      code: "draft_inquiry_not_pending",
      message: "draft inquiry is not pending",
      id: row.id,
      status: row.status
    };
  }

  await db.prepare("UPDATE draft_inquiries SET status = 'handled' WHERE id = ? AND status = 'pending'").bind(row.id).run();
  return { ok: true, closed_id: row.id };
}

async function findRecentDraftInquiry(
  db: D1Database,
  lineUserId: string,
  text: string,
  now: Date
): Promise<DraftInquiryRow | null> {
  const cutoffIso = new Date(now.getTime() - duplicateWindowMillis).toISOString();
  const row = await db
    .prepare(
      `SELECT * FROM draft_inquiries
       WHERE line_user_id = ? AND text = ? AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .bind(lineUserId, text, cutoffIso)
    .first<DraftInquiryRow>();
  return row ?? null;
}

async function createDraftInquiry(
  db: D1Database,
  args: {
    lineUserId: string;
    text: string;
    matchedKeyword: string;
    createdAt: string;
  }
): Promise<DraftInquiryRow> {
  const draft: DraftInquiryRow = {
    id: crypto.randomUUID(),
    line_user_id: args.lineUserId,
    text: args.text,
    matched_keyword: args.matchedKeyword,
    created_at: args.createdAt,
    status: "pending"
  };

  await db
    .prepare(
      `INSERT INTO draft_inquiries (id, line_user_id, text, matched_keyword, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(draft.id, draft.line_user_id, draft.text, draft.matched_keyword, draft.created_at, draft.status)
    .run();

  return draft;
}

async function pushManagerDraftInquiryReminder(
  env: Env,
  draft: DraftInquiryRow
): Promise<Exclude<DraftInquiryTriggerKind, "draft_inquiry_duplicate">> {
  if (!env.DB || !env.MANAGER_NOTIFY_TARGET) {
    console.warn("draft_inquiry.manager_reminder.skipped", {
      draftId: draft.id,
      reason: "MANAGER_NOTIFY_TARGET_not_configured"
    });
    if (env.DB) {
      await recordNotificationNotConfigured(env.DB, {
        kind: notificationKind,
        error: "MANAGER_NOTIFY_TARGET_not_configured",
        sentAt: draft.created_at,
        payloadPreview: preview(`draft inquiry skipped: ${draft.id}`)
      });
    }
    return "draft_inquiry_manager_not_configured";
  }

  const messageText = buildManagerDraftInquiryMessage(draft);
  try {
    const result = await sendReliableNotificationPush(env.DB, env, {
      orderNo: `draft_inquiry:${draft.id}`,
      kind: notificationKind,
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      sentAt: draft.created_at,
      payloadPreview: preview(messageText)
    });
    if (result.status !== "sent") {
      console.error("draft_inquiry.manager_reminder.failed", {
        draftId: draft.id,
        error: result.error
      });
      return "draft_inquiry_push_failed";
    }
  } catch (error) {
    console.error("draft_inquiry.manager_reminder.failed", {
      draftId: draft.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return "draft_inquiry_push_failed";
  }

  return "draft_inquiry_created";
}

function buildManagerDraftInquiryMessage(draft: DraftInquiryRow): string {
  const shortCode = draft.id.slice(0, 8);
  return [
    "民宿營運中台訂房草稿單",
    "狀態：pending",
    `短碼：${shortCode}`,
    `LINE user：${draft.line_user_id}`,
    `命中：${draft.matched_keyword}`,
    "客人原文：",
    draft.text,
    `銷單指令：銷單 ${shortCode}`,
    "全部銷單：銷單全部"
  ].join("\n");
}

function preview(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}
