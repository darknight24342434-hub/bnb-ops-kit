import type { Env } from "./config";
import { textMessage } from "./line/client";
import { hasNotificationLog, recordNotificationNotConfigured, sendReliableNotificationPush } from "./notifications";

const maxPayloadBytes = 8192;
const maxFieldChars = 2000;
const maxSummaryChars = 300;
const rateLimitWindowMs = 60 * 60 * 1000;
const rateLimitMaxPerIp = 10;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};

const ownerSubmissionFields = [
  "odd_account",
  "hall_names",
  "address_time_confirm",
  "parking",
  "room_dining_links",
  "faq_edits",
  "other",
  "contact"
] as const;

type OwnerSubmissionField = (typeof ownerSubmissionFields)[number];

type NormalizedOwnerSubmission = Record<OwnerSubmissionField, string>;

interface OwnerSubmissionParseResult {
  normalized: NormalizedOwnerSubmission;
  summary: string;
  hasAnyValue: boolean;
}

export interface OwnerSubmissionListItem {
  id: number;
  submitted_at: string;
  summary: string | null;
  status: string;
}

export interface NotifyOwnerSubmissionArgs {
  id: number;
  summary: string;
  sentAt: string;
}

export type OwnerSubmissionNotifyStatus = "sent" | "already_sent" | "not_configured" | "failed";

const fieldLabels: Record<OwnerSubmissionField, string> = {
  odd_account: "奧丁丁",
  hall_names: "館名",
  address_time_confirm: "地址/時間",
  parking: "停車",
  room_dining_links: "房型/餐飲",
  faq_edits: "小幫手回答",
  other: "其他",
  contact: "聯絡"
};

export function ownerSubmitOptionsResponse(): Response {
  // TODO: This public no-cookie form can later restrict origin after the final pages domain is fixed.
  return new Response(null, {
    status: 204,
    headers: corsHeaders
  });
}

export async function handleOwnerSubmit(request: Request, env: Env, now = new Date()): Promise<Response> {
  if (!env.DB) {
    return ownerSubmitJson({ error: "database_not_configured" }, 500);
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return ownerSubmitJson({ error: "invalid_json" }, 400);
  }

  const rawPayload = await request.text();
  if (new TextEncoder().encode(rawPayload).byteLength > maxPayloadBytes) {
    return ownerSubmitJson({ error: "too_large" }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return ownerSubmitJson({ error: "invalid_json" }, 400);
  }

  const payload = parseOwnerSubmissionPayload(parsed);
  if (!payload.hasAnyValue) {
    return ownerSubmitJson({ error: "empty" }, 400);
  }

  const sourceIp = request.headers.get("cf-connecting-ip")?.trim() || null;
  const submittedAt = now.toISOString();

  if (sourceIp) {
    const count = await countRecentSubmissionsByIp(env.DB, sourceIp, new Date(now.getTime() - rateLimitWindowMs));
    if (count >= rateLimitMaxPerIp) {
      return ownerSubmitJson({ error: "rate_limited" }, 429);
    }
  }

  const insertResult = await env.DB.prepare(
    `INSERT INTO owner_submissions (submitted_at, source_ip, payload, summary, status)
     VALUES (?, ?, ?, ?, 'new')`
  )
    .bind(submittedAt, sourceIp, rawPayload, payload.summary)
    .run();
  const id = Number(insertResult.meta.last_row_id);
  if (!Number.isFinite(id) || id <= 0) {
    console.error("owner_submission.insert.missing_id");
    return ownerSubmitJson({ error: "insert_failed" }, 500);
  }

  const notifyStatus = await notifyOwnerSubmission(env.DB, env, {
    id,
    summary: payload.summary,
    sentAt: submittedAt
  });
  if (notifyStatus === "failed") {
    return ownerSubmitJson({ error: "notify_failed", id }, 502);
  }

  return ownerSubmitJson({ ok: true, id }, 200);
}

export async function listOwnerSubmissions(
  db: D1Database,
  status: string | null
): Promise<OwnerSubmissionListItem[]> {
  const normalizedStatus = status?.trim() || "new";
  const statement =
    normalizedStatus === "all"
      ? db.prepare(
          `SELECT id, submitted_at, summary, status
           FROM owner_submissions
           ORDER BY submitted_at DESC, id DESC
           LIMIT 100`
        )
      : db
          .prepare(
            `SELECT id, submitted_at, summary, status
             FROM owner_submissions
             WHERE status = ?
             ORDER BY submitted_at DESC, id DESC
             LIMIT 100`
          )
          .bind(normalizedStatus);

  const result = await statement.all<OwnerSubmissionListItem>();
  return result.results ?? [];
}

export async function notifyOwnerSubmission(
  db: D1Database,
  env: Env,
  args: NotifyOwnerSubmissionArgs
): Promise<OwnerSubmissionNotifyStatus> {
  if (!env.MANAGER_NOTIFY_TARGET) {
    await recordNotificationNotConfigured(db, {
      kind: "owner_submission",
      error: "MANAGER_NOTIFY_TARGET_not_configured",
      sentAt: args.sentAt,
      payloadPreview: preview(`owner submission skipped: ${args.id}`)
    });
    return "not_configured";
  }

  const orderNo = ownerSubmissionDedupKey(args.id);
  if (await hasNotificationLog(db, orderNo, "owner_submission", env.MANAGER_NOTIFY_TARGET)) {
    return "already_sent";
  }

  const messageText = buildOwnerSubmissionPushMessage(args.summary);
  try {
    const result = await sendReliableNotificationPush(db, env, {
      orderNo,
      kind: "owner_submission",
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      sentAt: args.sentAt,
      payloadPreview: preview(messageText)
    });
    if (result.status !== "sent") {
      console.error("owner_submission.push.failed", {
        id: args.id,
        error: result.error
      });
      return "failed";
    }
  } catch (error) {
    console.error("owner_submission.push.failed", {
      id: args.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return "failed";
  }

  await db.prepare("UPDATE owner_submissions SET notified_at = ? WHERE id = ?").bind(args.sentAt, args.id).run();

  return "sent";
}

function ownerSubmitJson(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*"
    }
  });
}

function parseOwnerSubmissionPayload(input: unknown): OwnerSubmissionParseResult {
  const normalized = emptyNormalizedSubmission();
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      normalized,
      summary: "",
      hasAnyValue: false
    };
  }

  const source = input as Record<string, unknown>;
  for (const field of ownerSubmissionFields) {
    const value = source[field];
    normalized[field] = typeof value === "string" ? truncate(value, maxFieldChars) : "";
  }

  const summary = buildSummary(normalized);
  return {
    normalized,
    summary,
    hasAnyValue: ownerSubmissionFields.some((field) => normalized[field].trim().length > 0)
  };
}

function emptyNormalizedSubmission(): NormalizedOwnerSubmission {
  return {
    odd_account: "",
    hall_names: "",
    address_time_confirm: "",
    parking: "",
    room_dining_links: "",
    faq_edits: "",
    other: "",
    contact: ""
  };
}

function buildSummary(payload: NormalizedOwnerSubmission): string {
  const parts = ownerSubmissionFields
    .map((field) => {
      const value = payload[field].trim();
      return value ? `${fieldLabels[field]}: ${value}` : null;
    })
    .filter((part): part is string => Boolean(part));
  return truncate(parts.join("｜"), maxSummaryChars);
}

async function countRecentSubmissionsByIp(db: D1Database, sourceIp: string, since: Date): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM owner_submissions
       WHERE source_ip = ? AND submitted_at >= ?`
    )
    .bind(sourceIp, since.toISOString())
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

function buildOwnerSubmissionPushMessage(summary: string): string {
  return ["📩 業主回覆了（進度頁）", summary, "查看全部：用 /admin/owner-submissions"].join("\n");
}

function ownerSubmissionDedupKey(id: number): string {
  return `owner_submission:${id}`;
}

function truncate(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join("");
}

function preview(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}
