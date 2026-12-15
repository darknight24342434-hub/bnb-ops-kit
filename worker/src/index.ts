import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  AUTO_DISPATCH_CRON,
  runAutoDispatchJob
} from "./autoDispatch";
import { AvailabilityInputError, fetchAvailabilityRange } from "./availability";
import {
  D1BookingStore,
  applyBookingEnrichments,
  createManualBooking,
  importBookingsToStore,
  listBookingEnrichmentNeeded,
  listBookings,
  parseBookingsXlsx,
  updateBookingMeals,
  type BookingEnrichment,
  type BookingMealPatch
} from "./bookings";
import {
  BookingConfirmationError,
  createBookingConfirmationRequest,
  findBookingConfirmation,
  findBookingConfirmationBySourceMessage,
  storeBookingEvidenceArtifact,
  verifyBookingConfirmation
} from "./bookingConfirmations";
import { CleaningTemplateError } from "./cleaningTemplates";
import {
  CheckinRequestError,
  buildCheckinRequestMessage,
  confirmCheckinRequest,
  dismissCheckinRequest,
  findCheckinRequest,
  markCheckinRequestSent
} from "./checkinRequests";
import {
  CleaningDispatchInputError,
  createOrUpdateCleaningDispatchDraft,
  findCleaningDispatch,
  listCleaningDispatches,
  markCleaningDispatchSent
} from "./cleaningDispatches";
import { buildCleaningSummary, currentTaipeiDateString, isIsoDateString, listLineGroups } from "./cleaningReports";
import { consoleHtml, replyReviewStatuses } from "./console";
import { calendarHtml } from "./calendar";
import { buildConsoleSummary } from "./consoleSummary";
import { getLineConfig, type Env } from "./config";
import { closeDraftInquiryByCode, listDraftInquiries } from "./draftInquiries";
import {
  InternalIdentityInputError,
  listInternalLineIdentities,
  removeInternalLineIdentity,
  upsertInternalLineIdentity
} from "./internalIdentities";
import { push, textMessage } from "./line/client";
import { addLineDisplayNames } from "./line/displayNames";
import { routeLineWebhook, type LineWebhookBody } from "./line/router";
import { verifyLineSignature } from "./line/verify";
import { handleLineRelay } from "./line/relay";
import {
  handleOwnerSubmit,
  listOwnerSubmissions,
  ownerSubmitOptionsResponse
} from "./ownerSubmissions";
import {
  DAILY_NOTIFICATION_CRON,
  DOOR_CODE_NOTIFICATION_CRON,
  bindBookingLineUser,
  findBookingByOrderNo,
  getNotificationFailureSummary,
  handleScheduledNotification,
  isIsoDateString as isNotificationDateString,
  listNotificationLog,
  recordNotificationNotConfigured,
  sendReliableNotificationPush,
  sendDepositReminder,
  sendImportReminderIfNeeded,
  sendManagerTestPush,
  setBookingDoorCode,
  taipeiDateString
} from "./notifications";
import {
  PaymentEventError,
  confirmPaymentEvent,
  listPaymentEvents,
  rejectPaymentEvent
} from "./paymentEvents";
import {
  getThereAutoReplyPaused,
  getThereDirectReplyAllowlistValue,
  getThereReplyPriority,
  getThereReplyPriorityValue,
  setThereAutoReplyPaused,
  setThereDirectReplyAllowlist,
  setThereReplyPriority
} from "./there";
import { handleBridgeReply, listBridgeMediaSyncItems, listBridgePendingItems } from "./thereBridge";
import { INBOX_RETRY_CRON, runInboxRetry } from "./thereInbox";
import { getStoredMediaChunk, getStoredMediaManifest } from "./thereMedia";
import { isLineRichMenuTrigger } from "./replyConstants";
import {
  ReplyReviewError,
  approveReplyReviewItem,
  claimLineOaBrowserFallbackReviewItem,
  completeLineOaBrowserFallbackReviewItem,
  decideAndSendReplyReviewItem,
  decideReplyReviewItem,
  failLineOaBrowserFallbackReviewItem,
  getReplyAuthorityState,
  insertPendingReplyReviewDrafts,
  listReplyReviewItems,
  resolveReplyReviewLimit,
  reconcileReviewWorkItemHygiene,
  reconcileSupersededShadowReviewItems,
  rejectReplyReviewItem,
  sendApprovedReplyReviewItem,
  setReplyAuthorityState,
  type ReplyAuthorityStatus,
  type ReplyReviewDraftInput,
  type ReviewDecision
} from "./replyAuthority";
import {
  SENT_SHARE_LIFETIME_SECONDS,
  createSentShareToken,
  sentShareExpiredHtml,
  sentShareHtml,
  verifySentShareToken
} from "./sentShare";
import { runWatchdogScan } from "./watchdog";
import { approveWorkflowReply, captureWorkflow, processWorkflow, sendWorkflowReplies, workflowStatus, WorkflowInputError } from "./workflow/pipeline";
import { resolveWorkflowReview } from './workflow/review';

const LOCAL_ORIGIN_DEFAULT_TIMEOUT_MS = 10_000;

function localOriginTimeoutMs(env: Env): number {
  const parsed = Number(env.LOCAL_ORIGIN_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 1000 && parsed <= 60_000 ? parsed : LOCAL_ORIGIN_DEFAULT_TIMEOUT_MS;
}

const LOCAL_UNAVAILABLE_PAGE = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>暫時無法連線｜Example B&B</title><style>body{margin:0;font-family:system-ui,-apple-system,"Noto Sans TC",sans-serif;background:#f6f1e7;color:#1f3a2e;display:flex;min-height:100vh;align-items:center;justify-content:center}main{max-width:26rem;margin:1.5rem;padding:1.5rem;background:#fff;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.08)}h1{font-size:1.25rem;margin:0 0 .75rem}p{line-height:1.7;margin:.5rem 0}</style></head><body><main><h1>系統暫時無法連線</h1><p>請稍後再重新整理頁面。</p><p>急事請直接用 LINE 聯絡管家。</p></main></body></html>`;

/** Outage answer when local-node is down, slow or behind a tunnel error page: a short page for browsers, JSON for API callers. */
function localOriginUnavailable(wantsPage: boolean, markOrigin: boolean): Response {
  const headers = new Headers({ "cache-control": "private, no-store", "retry-after": "30" });
  if (markOrigin) headers.set("x-bnb-origin", "local");
  if (wantsPage) {
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(LOCAL_UNAVAILABLE_PAGE, { status: 503, headers });
  }
  headers.set("content-type", "application/json; charset=UTF-8");
  return new Response(JSON.stringify({ ok: false, error: "local_origin_unavailable" }), { status: 503, headers });
}

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  const runtimeEnv = (c.env ?? {}) as Env;
  const method = c.req.method.toUpperCase();
  const incomingUrl = new URL(c.req.url);
  const path = incomingUrl.pathname;
  const cloudReadOnly = runtimeEnv.LOCAL_PRIMARY_MODE === "1";
  const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const permittedTransitPath = path === "/relay/line/send" || path === "/line/webhook";

  // A quick Cloudflare Tunnel URL is public by construction.  Only the stable
  // edge Worker may reach the local-node origin; direct localhost remains available
  // to the local-node operator without an extra browser header.
  const localOriginProtected = Boolean(runtimeEnv.LOCAL_ORIGIN_TOKEN) && !runtimeEnv.LOCAL_ORIGIN_URL;
  const isLoopback = incomingUrl.hostname === "127.0.0.1" || incomingUrl.hostname === "localhost";
  if (
    localOriginProtected &&
    !isLoopback &&
    c.req.header("x-local-origin-token") !== runtimeEnv.LOCAL_ORIGIN_TOKEN
  ) {
    return c.json({ ok: false, error: "pc2_origin_unauthorized" }, 401);
  }

  if (cloudReadOnly && runtimeEnv.LOCAL_ORIGIN_URL && !permittedTransitPath) {
    const originUrl = new URL(runtimeEnv.LOCAL_ORIGIN_URL);
    originUrl.pathname = incomingUrl.pathname;
    originUrl.search = incomingUrl.search;
    const headers = new Headers(c.req.raw.headers);
    headers.delete("host");
    headers.set("x-local-origin-token", runtimeEnv.LOCAL_ORIGIN_TOKEN ?? "");
    // The stable cloud Worker still owns the original owner/viewer passcodes.
    // Validate them at the edge and translate only the role into local-node-local
    // credentials.  The original passcode is never stored in or revealed to
    // the local runtime, and invalid tokens remain invalid downstream.
    const consoleRole = resolveConsoleRole(c.req.header("x-admin-token") ?? null, runtimeEnv);
    if (consoleRole === "admin" && runtimeEnv.LOCAL_ORIGIN_TOKEN) {
      headers.set("x-admin-token", runtimeEnv.LOCAL_ORIGIN_TOKEN);
    } else if (consoleRole === "viewer" && runtimeEnv.LOCAL_ORIGIN_TOKEN) {
      headers.set("x-admin-token", `${runtimeEnv.LOCAL_ORIGIN_TOKEN}.viewer`);
    }
    const wantsPage = safeMethod && (c.req.header("accept") ?? "").toLowerCase().includes("text/html");
    const timeoutMs = localOriginTimeoutMs(runtimeEnv);
    // The timer covers only the wait for response headers; once local-node answers,
    // a long body (media, exports) streams without a deadline.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(originUrl.toString(), {
        method,
        headers,
        body: safeMethod ? undefined : c.req.raw.body,
        redirect: "manual",
        signal: controller.signal
      });
      clearTimeout(timer);
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (response.status >= 500 && contentType.includes("text/html")) {
        console.error("local.origin.bad_gateway_html", {
          status: response.status,
          path
        });
        return localOriginUnavailable(wantsPage, true);
      }
      const proxied = new Response(response.body, response);
      proxied.headers.set("x-bnb-origin", "local");
      proxied.headers.set("cache-control", "private, no-store");
      return proxied;
    } catch (error) {
      clearTimeout(timer);
      const timedOut = controller.signal.aborted;
      console.error(timedOut ? "local.origin.timeout" : "local.origin.unavailable", {
        path,
        timeoutMs: timedOut ? timeoutMs : undefined,
        message: error instanceof Error ? error.message : "unknown error"
      });
      return localOriginUnavailable(wantsPage, false);
    }
  }

  if (cloudReadOnly && !safeMethod && !permittedTransitPath) {
    return c.json({ ok: false, error: "pc2_local_primary_read_only" }, 503);
  }
  await next();
});

export type ConsoleRole = "admin" | "viewer";

app.onError((error, c) => {
  if (error instanceof InvalidJsonBodyError) {
    return c.json({ ok: false, error: "invalid_json" }, 400);
  }

  console.error("request.failed", {
    message: error instanceof Error ? error.message : "unknown error"
  });
  return c.json({ ok: false, error: "internal_server_error" }, 500);
});

app.get("/health", (c) => {
  return c.json({
    ok: true,
    service: "bnb-ops-worker"
  });
});

app.get("/r/sent/:token", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const valid = await verifySentShareToken(c.req.param("token"), c.env.ADMIN_API_TOKEN);
  if (!valid) {
    return c.html(sentShareExpiredHtml(), 410);
  }
  if (!c.env.DB) {
    return c.html(
      sentShareExpiredHtml().replace("連結已失效", "清冊暫時無法讀取").replace(
        "這份已發送清冊的分享連結已過期或無效，請向提供連結的人索取新的連結。",
        "目前無法讀取已發送清冊，請稍後再試。"
      ),
      500
    );
  }

  const reviewItems = await listReplyReviewItems(c.env.DB, "sent");
  const items = await addLineDisplayNames(c.env, c.env.DB, reviewItems);
  return c.html(sentShareHtml(items));
});

app.get("/console", (c) => {
  c.header("Cache-Control", "no-store");
  return c.html(consoleHtml);
});

app.get("/calendar", (c) => {
  c.header("Cache-Control", "no-store");
  return c.html(calendarHtml);
});

app.post("/relay/line/send", (c) => handleLineRelay(c.req.raw, c.env));

app.options("/owner/submit", () => ownerSubmitOptionsResponse());

app.post("/owner/submit", (c) => {
  return handleOwnerSubmit(c.req.raw, c.env);
});

app.post("/line/webhook", async (c) => {
  let config;

  try {
    config = getLineConfig(c.env);
  } catch (error) {
    console.error("line.config.missing", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return c.json({ ok: false, error: "server_not_configured" }, 500);
  }

  const rawBody = await c.req.text();
  const signature = c.req.header("x-line-signature") ?? null;
  const verified = await verifyLineSignature(rawBody, config.channelSecret, signature);

  if (!verified) {
    return c.json({ ok: false, error: "invalid_signature" }, 401);
  }

  // LINE still requires a 2xx acknowledgement.  In local-node-primary mode the
  // authenticated Chrome scanner is the capture source, so the cloud edge
  // performs no D1 writes and no reply work.
  if (c.env.LOCAL_PRIMARY_MODE === "1") {
    if (c.env.LINE_WORKFLOW_ENABLED === "1") {
      return c.json({ ok: false, error: "workflow_requires_local_runtime" }, 503);
    }
    return c.json({ ok: true, result: { mode: "pc2_local_capture" } });
  }

  let webhookBody: LineWebhookBody;
  try {
    webhookBody = JSON.parse(rawBody) as LineWebhookBody;
  } catch {
    return c.json({ ok: false, error: "invalid_json" }, 400);
  }

  let executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined;
  try {
    executionCtx = c.executionCtx;
  } catch {
    executionCtx = undefined;
  }

  if (c.env.LINE_WORKFLOW_ENABLED === "1") {
    if (new TextEncoder().encode(rawBody).byteLength > 128 * 1024) {
      return c.json({ ok: false, error: "payload_too_large" }, 413);
    }
    try {
      const captured = await captureWorkflow(c.env, webhookBody);
      // Pilot events never enter the legacy AI path a second time.
      webhookBody = captured.legacy;
      // Durable rows survive even if this best-effort wake-up fails.
      if (executionCtx && captured.captured) executionCtx.waitUntil(processWorkflow(c.env).catch(() => undefined));
      const result = await routeLineWebhook(webhookBody, c.env, undefined, executionCtx);
      return c.json({ ok: true, result, workflowCaptured: captured.captured });
    } catch (error) {
      return c.json({ ok: false, error: error instanceof WorkflowInputError ? error.message : "workflow_capture_unavailable" },
        error instanceof WorkflowInputError ? 400 : 503);
    }
  }

  const result = await routeLineWebhook(webhookBody, c.env, undefined, executionCtx);
  return c.json({
    ok: true,
    result
  });
});

// Pilot endpoints use the same admin credential as the existing console.
// Processing and sending are separate; no workflow reply is auto-approved.
app.use("/admin/line-workflow/*", async (c, next) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  c.header("Cache-Control", "no-store");
  if (c.env.LINE_WORKFLOW_ENABLED !== "1" || c.env.LOCAL_PRIMARY_MODE === "1" || !c.env.DB) {
    return c.json({ ok: false, error: "workflow_disabled" }, 503);
  }
  try { await next(); } catch {
    return c.json({ ok: false, error: "workflow_operation_failed" }, 503);
  }
});
app.get("/admin/line-workflow/status", async c => c.json({ ok: true, result: await workflowStatus(c.env) }));
app.post("/admin/line-workflow/process", async c => c.json({ ok: true, result: await processWorkflow(c.env) }));
app.post("/admin/line-workflow/outbox/:id/approve", async c => {
  const approved = await approveWorkflowReply(c.env, c.req.param("id"));
  return c.json({ ok: approved }, approved ? 200 : 409);
});
app.post("/admin/line-workflow/send", async c => c.json({ ok: true, result: await sendWorkflowReplies(c.env) }));
app.post('/admin/line-workflow/inbox/:id/resolve',async c=>{
  let body: {revision?:unknown;reason?:unknown};
  try { body=await c.req.json(); } catch { return c.json({ok:false,error:'invalid_json'},400); }
  if(!body||!Number.isSafeInteger(body.revision)||Number(body.revision)<1||typeof body.reason!=='string'||!body.reason.trim()||body.reason.length>500)
    return c.json({ok:false,error:'revision_and_reason_required'},400);
  const ok=await resolveWorkflowReview(c.env,c.req.param('id'),Number(body.revision),body.reason.trim());
  return c.json({ok},ok?200:409);
});

app.post("/there/booking-confirmations/requests", async (c) => {
  const unauthorized = requireBookingBridgeToken(
    c.req.header("x-bridge-token") ?? null,
    c.env
  );
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{
    inquiry_id?: unknown;
    source_message_ids?: unknown;
    checkin_date?: unknown;
    checkout_date?: unknown;
    building?: unknown;
    room_type_raw?: unknown;
    guests_total?: unknown;
    total_amount?: unknown;
    customer_name?: unknown;
    usable_phone?: unknown;
  }>(c.req.raw);
  try {
    const request = await createBookingConfirmationRequest(
      c.env.DB,
      c.env.BOOKING_EVIDENCE_HMAC_KEY,
      {
        inquiryId: typeof body.inquiry_id === "string" ? body.inquiry_id : "",
        sourceMessageIds: Array.isArray(body.source_message_ids)
          ? body.source_message_ids.filter((value): value is string => typeof value === "string")
          : [],
        checkinDate: typeof body.checkin_date === "string" ? body.checkin_date : "",
        checkoutDate: typeof body.checkout_date === "string" ? body.checkout_date : "",
        building: typeof body.building === "string" ? body.building : "",
        roomType: typeof body.room_type_raw === "string" ? body.room_type_raw : "",
        guestsTotal: typeof body.guests_total === "number" ? body.guests_total : Number.NaN,
        totalAmount: typeof body.total_amount === "number" ? body.total_amount : Number.NaN,
        customerName: typeof body.customer_name === "string" ? body.customer_name : "",
        usablePhone: typeof body.usable_phone === "string" ? body.usable_phone : ""
      }
    );
    return c.json({ ok: true, request });
  } catch (error) {
    if (error instanceof BookingConfirmationError) {
      const status =
        error.code === "booking_evidence_not_configured"
          ? 500
          : error.code === "draft_inquiry_not_found"
            ? 404
            : error.code === "confirmation_request_conflict" ||
                error.code === "source_message_conflict" ||
                error.code === "booking_confirmation_state_changed"
              ? 409
              : 400;
      return c.json({ ok: false, error: error.code, message: error.message }, status);
    }
    throw error;
  }
});

app.post("/admin/booking-evidence/artifacts", async (c) => {
  const unauthorized = requireBookingEvidenceToken(
    c.req.header("x-booking-evidence-token") ?? null,
    c.env
  );
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{
    inquiry_id?: unknown;
    kind?: unknown;
    source_url?: unknown;
    captured_at?: unknown;
    payload?: unknown;
  }>(c.req.raw);
  try {
    const artifact = await storeBookingEvidenceArtifact(
      c.env.DB,
      c.env.BOOKING_EVIDENCE_HMAC_KEY,
      {
        inquiryId: typeof body.inquiry_id === "string" ? body.inquiry_id : "",
        kind:
          body.kind === "order_query" ||
          body.kind === "order_detail" ||
          body.kind === "inventory_stays"
            ? body.kind
            : ("" as "order_query"),
        sourceUrl: typeof body.source_url === "string" ? body.source_url : "",
        capturedAt: typeof body.captured_at === "string" ? body.captured_at : "",
        payload: body.payload
      }
    );
    return c.json({ ok: true, artifact });
  } catch (error) {
    if (error instanceof BookingConfirmationError) {
      const status =
        error.code === "booking_evidence_not_configured"
          ? 500
          : error.code === "confirmation_request_not_found"
            ? 404
            : error.code === "booking_confirmation_state_changed"
              ? 409
              : 400;
      return c.json({ ok: false, error: error.code, message: error.message }, status);
    }
    throw error;
  }
});

app.get("/there/booking-confirmations/by-message/:source_message_id", async (c) => {
  const unauthorized = requireBookingBridgeToken(
    c.req.header("x-bridge-token") ?? null,
    c.env
  );
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const confirmation = await findBookingConfirmationBySourceMessage(
    c.env.DB,
    c.req.param("source_message_id")
  );
  if (!confirmation) {
    return c.json(
      {
        ok: false,
        status: "pending",
        ready_for_customer_reply: false
      },
      404
    );
  }
  return c.json({ ok: true, confirmation });
});

app.get("/there/booking-confirmations/:inquiry_id", async (c) => {
  const unauthorized = requireBookingBridgeToken(
    c.req.header("x-bridge-token") ?? null,
    c.env
  );
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const confirmation = await findBookingConfirmation(c.env.DB, c.req.param("inquiry_id"));
  if (!confirmation) {
    return c.json(
      {
        ok: false,
        status: "pending",
        ready_for_customer_reply: false
      },
      404
    );
  }
  return c.json({ ok: true, confirmation });
});

// 診斷用：查 LINE 官方帳號主動推送（push）的月額度與已用量。
app.get("/there/line-quota", async (c) => {
  const unauthorized = requireBridgeToken(c.req.header("x-bridge-token") ?? null, c.env.THERE_BRIDGE_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  const token = c.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) {
    return c.json({ ok: false, error: "line_token_missing" }, 500);
  }
  try {
    const auth = { Authorization: `Bearer ${token}` };
    const [quotaRes, consRes, botInfoRes] = await Promise.all([
      fetch("https://api.line.me/v2/bot/message/quota", { headers: auth }),
      fetch("https://api.line.me/v2/bot/message/quota/consumption", { headers: auth }),
      fetch("https://api.line.me/v2/bot/info", { headers: auth })
    ]);
    return c.json({
      ok: true,
      quota_status: quotaRes.status,
      quota: await quotaRes.json().catch(() => null),
      consumption_status: consRes.status,
      consumption: await consRes.json().catch(() => null),
      bot_info_status: botInfoRes.status,
      bot_info: await botInfoRes.json().catch(() => null)
    });
  } catch (error) {
    return c.json({ ok: false, error: error instanceof Error ? error.message : "unknown" }, 500);
  }
});

// AI小幫手拉取橋接：local-node 定時拉取所有待回覆文字／圖片／貼圖，產完草稿後送回 Worker。
// 驗 x-bridge-token 對 THERE_BRIDGE_TOKEN，沿用五秘密互異檢查（requireBookingBridgeToken）。
app.get("/there/bridge/pending", async (c) => {
  const unauthorized = requireBookingBridgeToken(c.req.header("x-bridge-token") ?? null, c.env);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  // This endpoint drives the real-time drafting queue. Reading it from an
  // unconstrained D1 replica can hide freshly imported inbox/shadow rows for
  // minutes, so anchor the session at primary and keep all follow-up context
  // reads consistent with that first query. Test doubles created before the
  // Sessions API remain supported by the runtime guard.
  const bridgeDb = typeof c.env.DB.withSession === "function"
    ? c.env.DB.withSession("first-primary") as unknown as D1Database
    : c.env.DB;
  const items = await listBridgePendingItems(bridgeDb, c.env.CLEANING_GROUP_TARGET);
  const mediaSync = await listBridgeMediaSyncItems(bridgeDb);
  return c.json({ ok: true, items, media_sync: mediaSync });
});

app.get("/there/bridge/media/:id", async (c) => {
  const unauthorized = requireBookingBridgeToken(c.req.header("x-bridge-token") ?? null, c.env);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);

  const id = c.req.param("id").trim();
  const partText = c.req.query("part") ?? "";
  if (!/^\d+$/.test(partText)) return c.json({ ok: false, error: "part_required" }, 400);
  const part = Number(partText);
  const manifest = await getStoredMediaManifest(c.env.DB, id);
  if (!manifest) return c.json({ ok: false, error: "media_not_ready" }, 404);
  if (!Number.isSafeInteger(part) || part < 0 || part >= manifest.chunk_count) {
    return c.json({ ok: false, error: "part_out_of_range" }, 416);
  }
  const chunk = await getStoredMediaChunk(c.env.DB, id, part);
  if (!chunk) return c.json({ ok: false, error: "media_chunk_missing" }, 404);
  return new Response(chunk, {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "private, no-store",
      "x-media-mime-type": manifest.mime_type,
      "x-media-sha256": manifest.sha256,
      "x-media-part": String(part),
      "x-media-parts": String(manifest.chunk_count)
    }
  });
});

app.post("/there/bridge/reply", async (c) => {
  const unauthorized = requireBookingBridgeToken(c.req.header("x-bridge-token") ?? null, c.env);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ id?: unknown; reply?: unknown }>(c.req.raw);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const reply = typeof body.reply === "string" ? body.reply.trim() : "";
  if (!id) {
    return c.json({ ok: false, error: "id_required" }, 400);
  }
  if (!reply) {
    return c.json({ ok: false, error: "reply_required" }, 400);
  }

  const result = await handleBridgeReply(c.env, c.env.DB, id, reply);
  if (result.ok) {
    return c.json(result);
  }
  const status =
    result.error === "not_found"
      ? 404
      : result.error === "already_replied" || result.error === "paused" || result.error === "stale_conversation"
        ? 409
        : result.error === "freshness_unavailable"
          ? 503
        : result.error === "push_failed"
          ? 502
          : 400;
  return c.json(result, status);
});

app.post("/there/conversations/:conversation_id/hold", async (c) => {
  const unauthorized = requireBookingBridgeToken(c.req.header("x-bridge-token") ?? null, c.env);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ reason?: unknown; actor?: unknown }>(c.req.raw);
  const conversationId = c.req.param("conversation_id").trim();
  const state = await setReplyAuthorityState(c.env.DB, {
    conversationId,
    status: "hold",
    actor: typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "there_bridge",
    reason: typeof body.reason === "string" ? body.reason.trim() : "bridge_hold"
  });
  return c.json({ ok: true, state });
});

app.get("/admin/reply-review/share-link", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  const expiresAtEpoch = Math.floor(Date.now() / 1000) + SENT_SHARE_LIFETIME_SECONDS;
  const token = await createSentShareToken(c.env.ADMIN_API_TOKEN!, expiresAtEpoch);
  const url = new URL(`/r/sent/${token}`, c.req.url).toString();
  c.header("Cache-Control", "private, no-store");
  return c.json({
    ok: true,
    url,
    expires_at: new Date(expiresAtEpoch * 1000).toISOString()
  });
});

app.get("/admin/reply-review/page", (c) => {
  return c.html(replyReviewHtml);
});

app.get("/admin/reply-review", async (c) => {
  const role = resolveConsoleRole(c.req.header("x-admin-token") ?? null, c.env);
  if (!role) {
    return unauthorizedResponse();
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }
  const status = c.req.query("status")?.trim() || "pending";
  const limit = resolveReplyReviewLimit(status, c.req.query("limit")?.trim());
  // Read one extra row so the console can show that older history exists.
  const rows = await listReplyReviewItems(c.env.DB, status, { limit: limit === null ? null : limit + 1 });
  const truncated = limit !== null && rows.length > limit;
  const reviewItems = truncated ? rows.slice(0, limit) : rows;
  const items = await addLineDisplayNames(c.env, c.env.DB, reviewItems);
  return c.json({ ok: true, items, limit, truncated });
});

app.post("/admin/reply-review/drafts", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ items?: unknown }>(c.req.raw);
  const items = parseReplyReviewDraftInputs(body.items);
  if (!items) {
    return c.json({ ok: false, error: "invalid_review_drafts" }, 400);
  }

  const result = await insertPendingReplyReviewDrafts(c.env.DB, items);
  return c.json({ ok: true, ...result });
});

// local-node-only maintenance endpoints keep all writes inside the running local
// Worker. This avoids spawning a second Miniflare/Wrangler process against the
// same SQLite files while the Worker is serving the console.
app.get("/admin/local/sent-records", async (c) => {
  const denied = requirePc2LocalMaintenanceRequest(c.req.raw, c.env);
  if (denied) return denied;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const result = await c.env.DB.prepare(
    `SELECT 'reply_review_items:' || id AS ref,
            COALESCE(final_text, draft_text) AS text,
            sent_at,
            conversation_id AS chat_id
       FROM reply_review_items
      WHERE status IN ('sent', 'approved')
        AND sent_at IS NOT NULL
        AND COALESCE(final_text, draft_text) IS NOT NULL
      UNION ALL
     SELECT 'notification_log:' || id AS ref, payload_preview AS text, sent_at, target AS chat_id
       FROM notification_log
      WHERE status='sent' AND payload_preview IS NOT NULL`
  ).all<{ ref: string; text: string; sent_at: string; chat_id: string | null }>();
  return c.json({ ok: true, records: result.results ?? [] });
});

app.get("/admin/local/nickname-sync-candidates", async (c) => {
  const denied = requirePc2LocalMaintenanceRequest(c.req.raw, c.env);
  if (denied) return denied;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const requestedDays = Number(c.req.query("lookback_days") || "30");
  const lookbackDays = Number.isInteger(requestedDays)
    ? Math.min(180, Math.max(1, requestedDays))
    : 30;
  const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const result = await c.env.DB.prepare(
    `SELECT r.inquiry_id, r.checkin_date, r.checkout_date, r.building, r.room_type_raw,
            r.guests_total, r.status, r.updated_at, d.line_user_id
       FROM booking_confirmation_requests r
       JOIN draft_inquiries d ON d.id = r.inquiry_id
      WHERE r.status IN ('pending', 'confirmed')
        AND r.updated_at >= ?
      ORDER BY r.updated_at DESC
      LIMIT 100`
  ).bind(since).all<Record<string, unknown>>();
  return c.json({ ok: true, candidates: result.results ?? [] });
});

app.post("/admin/local/shadow-import", async (c) => {
  const denied = requirePc2LocalMaintenanceRequest(c.req.raw, c.env);
  if (denied) return denied;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const body = await readJsonBody<{ sql?: unknown; run_at?: unknown; expected_count?: unknown }>(c.req.raw);
  const sql = typeof body.sql === "string" ? body.sql : "";
  const runAt = typeof body.run_at === "string" ? body.run_at.trim() : "";
  const expectedCount = Number(body.expected_count);
  if (
    !sql.startsWith("-- generated by minsu_shadow_import.mjs") ||
    new TextEncoder().encode(sql).byteLength > 5 * 1024 * 1024 ||
    !runAt ||
    !Number.isInteger(expectedCount) ||
    expectedCount < 0 ||
    expectedCount > 5000
  ) {
    return c.json({ ok: false, error: "invalid_pc2_shadow_import" }, 400);
  }
  const executableSql = sql.replace(/^-- generated by minsu_shadow_import\.mjs\r?\n/, "");
  const statements = splitPc2ShadowImportStatements(executableSql);
  if (statements.length === 0 || statements.some((statement) => !isAllowedPc2ShadowStatement(statement))) {
    return c.json({ ok: false, error: "invalid_pc2_shadow_statements" }, 400);
  }
  try {
    for (let offset = 0; offset < statements.length; offset += 50) {
      await c.env.DB.batch(
        statements.slice(offset, offset + 50).map((statement) => c.env.DB!.prepare(statement))
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 500) : "unknown_error";
    console.error("local.shadow_import.failed", { detail });
    return c.json({ ok: false, error: "shadow_import_failed", detail }, 500);
  }
  const row = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM console_shadow_messages WHERE scanned_at = ?"
  ).bind(runAt).first<{ n: number }>();
  const found = Number(row?.n ?? 0);
  if (found !== expectedCount) {
    return c.json({ ok: false, error: "shadow_import_readback_mismatch", expected: expectedCount, found }, 409);
  }
  return c.json({ ok: true, found });
});

app.post("/admin/local/reconcile-line-safety", async (c) => {
  const denied = requirePc2LocalMaintenanceRequest(c.req.raw, c.env);
  if (denied) return denied;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const now = new Date().toISOString();
  let reviewItemsReclassified = 0;
  let inboxItemsCompleted = 0;
  const reviews = await c.env.DB.prepare(
    "SELECT id, source_text FROM reply_review_items WHERE status='pending'"
  ).all<{ id: string; source_text: string | null }>();
  for (const row of reviews.results ?? []) {
    if (!isLineRichMenuTrigger(row.source_text)) continue;
    const result = await c.env.DB.prepare(
      `UPDATE reply_review_items
          SET draft_kind='line_oa_auto_reply',
              draft_text='LINE 自動回覆：圖文選單已觸發',
              blocked_reason='line_rich_menu_trigger_auto_reply_managed',
              updated_at=?
        WHERE id=? AND status='pending'`
    ).bind(now, row.id).run();
    reviewItemsReclassified += Number(result.meta?.changes ?? 0);
  }
  const inbox = await c.env.DB.prepare(
    "SELECT id, payload FROM there_inbox WHERE status IN ('pending','paused_skip') AND message_type='text'"
  ).all<{ id: string; payload: string | null }>();
  for (const row of inbox.results ?? []) {
    if (!isLineRichMenuTrigger(row.payload)) continue;
    const result = await c.env.DB.prepare(
      `UPDATE there_inbox
          SET status='done', last_error='line_rich_menu_trigger_auto_reply_managed', updated_at=?
        WHERE id=? AND status IN ('pending','paused_skip')`
    ).bind(now, row.id).run();
    inboxItemsCompleted += Number(result.meta?.changes ?? 0);
  }
  const failedPushes = await c.env.DB.prepare(
    `UPDATE reply_review_items
        SET blocked_reason='line_manual_reply_required:push_400', updated_at=?
      WHERE status='pending' AND line_status=400
        AND blocked_reason IN ('line_review_push_400','line_oa_browser_fallback_failed:oa_http_403')`
  ).bind(now).run();
  return c.json({
    ok: true,
    review_items_reclassified: reviewItemsReclassified,
    inbox_items_completed: inboxItemsCompleted,
    failed_pushes_reclassified: Number(failedPushes.meta?.changes ?? 0)
  });
});

app.post("/admin/local/reconcile-review-work-items", async (c) => {
  const denied = requirePc2LocalMaintenanceRequest(c.req.raw, c.env);
  if (denied) return denied;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const report = await reconcileReviewWorkItemHygiene(
    c.env.DB,
    new Date(),
    c.env.CLEANING_GROUP_TARGET
  );
  return c.json({ ok: true, ...report });
});

app.post("/admin/reply-review/oa-fallback/claim", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const item = await claimLineOaBrowserFallbackReviewItem(c.env.DB);
  return c.json({ ok: true, item });
});

app.post("/admin/reply-review/:id/oa-fallback/complete", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const body = await readJsonBody<{ receipt?: unknown }>(c.req.raw);
  const receipt = typeof body.receipt === "string" ? body.receipt.trim() : "";
  if (!receipt) return c.json({ ok: false, error: "invalid_receipt" }, 400);
  try {
    const item = await completeLineOaBrowserFallbackReviewItem(c.env.DB, c.req.param("id"), receipt);
    return c.json({ ok: true, item });
  } catch (error) {
    if (error instanceof ReplyReviewError) return c.json({ ok: false, error: error.code }, 409);
    throw error;
  }
});

app.post("/admin/reply-review/:id/oa-fallback/fail", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const body = await readJsonBody<{ reason?: unknown }>(c.req.raw);
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) return c.json({ ok: false, error: "invalid_reason" }, 400);
  try {
    const item = await failLineOaBrowserFallbackReviewItem(c.env.DB, c.req.param("id"), reason);
    return c.json({ ok: true, item });
  } catch (error) {
    if (error instanceof ReplyReviewError) return c.json({ ok: false, error: error.code }, 409);
    throw error;
  }
});

app.post("/admin/reply-review/:id/approve", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ actor?: unknown; edited_text?: unknown; annotation?: unknown }>(c.req.raw);
  const actor = typeof body.actor === "string" ? body.actor.trim() : "";
  if (!actor) {
    return c.json({ ok: false, error: "invalid_actor" }, 400);
  }
  if (body.edited_text !== undefined && typeof body.edited_text !== "string") {
    return c.json({ ok: false, error: "invalid_edited_text" }, 400);
  }
  if (body.annotation !== undefined && typeof body.annotation !== "string") {
    return c.json({ ok: false, error: "invalid_annotation" }, 400);
  }

  try {
    const outcome = await decideAndSendReplyReviewItem(c.env, c.env.DB, {
      id: c.req.param("id"),
      actor,
      editedText: body.edited_text,
      annotation: typeof body.annotation === "string" ? body.annotation.trim() : null
    });
    if (!outcome.ok) {
      return c.json(
        { ok: false, error: outcome.error, item: outcome.item },
        outcome.status as ContentfulStatusCode
      );
    }
    return c.json({ ok: true, item: outcome.item });
  } catch (error) {
    if (error instanceof ReplyReviewError) {
      const status = error.code === "review_freshness_unavailable"
        ? 503
        : error.code === "review_item_not_pending" ||
            error.code === "review_already_answered" ||
            error.code === "line_manual_reply_required"
          ? 409
          : 400;
      return c.json({ ok: false, error: error.code }, status);
    }
    throw error;
  }
});

app.post("/admin/reply-review/:id/reject", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ actor?: unknown; annotation?: unknown }>(c.req.raw);
  const actor = typeof body.actor === "string" ? body.actor.trim() : "";
  if (!actor) {
    return c.json({ ok: false, error: "invalid_actor" }, 400);
  }
  if (body.annotation !== undefined && typeof body.annotation !== "string") {
    return c.json({ ok: false, error: "invalid_annotation" }, 400);
  }
  const rejectReason = typeof body.annotation === "string" ? body.annotation.trim() : "";
  if (!rejectReason) {
    return c.json({ ok: false, error: "reject_reason_required" }, 400);
  }

  try {
    const item = await rejectReplyReviewItem(c.env.DB, {
      id: c.req.param("id"),
      actor,
      annotation: rejectReason
    });
    return c.json({ ok: true, item });
  } catch (error) {
    if (error instanceof ReplyReviewError) {
      return c.json({ ok: false, error: error.code }, 409);
    }
    throw error;
  }
});

app.post("/admin/reply-review/:id/send", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  try {
    const item = await sendApprovedReplyReviewItem(c.env, c.env.DB, c.req.param("id"));
    return c.json({ ok: true, item });
  } catch (error) {
    if (
      error instanceof ReplyReviewError &&
      (error.code === "review_item_not_approved" ||
        error.code === "shadow_delivery_target_unresolved" ||
        error.code === "review_already_answered" ||
        error.code === "review_freshness_unavailable")
    ) {
      return c.json(
        { ok: false, error: error.code },
        error.code === "review_freshness_unavailable" ? 503 : 409
      );
    }
    throw error;
  }
});

app.post("/admin/reply-review/:id/decide-send", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{
    action?: unknown;
    actor?: unknown;
    edited_text?: unknown;
    annotation?: unknown;
  }>(c.req.raw);
  const action = body.action;
  if (action !== "approve" && action !== "reject") {
    return c.json({ ok: false, error: "invalid_action" }, 400);
  }
  const actor = typeof body.actor === "string" ? body.actor.trim() : "";
  if (!actor) {
    return c.json({ ok: false, error: "invalid_actor" }, 400);
  }
  if (body.edited_text !== undefined && typeof body.edited_text !== "string") {
    return c.json({ ok: false, error: "invalid_edited_text" }, 400);
  }
  if (body.annotation !== undefined && typeof body.annotation !== "string") {
    return c.json({ ok: false, error: "invalid_annotation" }, 400);
  }
  const annotation = typeof body.annotation === "string" ? body.annotation.trim() : "";
  if (action === "reject" && !annotation) {
    return c.json({ ok: false, error: "reject_reason_required" }, 400);
  }

  try {
    if (action === "reject") {
      const item = await rejectReplyReviewItem(c.env.DB, {
        id: c.req.param("id"),
        actor,
        annotation
      });
      return c.json({ ok: true, item });
    }
    const result = await decideAndSendReplyReviewItem(c.env, c.env.DB, {
      id: c.req.param("id"),
      actor,
      editedText: body.edited_text,
      annotation: annotation || null
    });
    if (result.ok) {
      return c.json({ ok: true, item: result.item });
    }
    return c.json(
      { ok: false, error: result.error, item: result.item },
      result.status as ContentfulStatusCode
    );
  } catch (error) {
    if (error instanceof ReplyReviewError) {
      const status = error.code === "review_freshness_unavailable"
        ? 503
        : error.code === "review_item_not_pending" ||
            error.code === "review_item_not_approved" ||
            error.code === "review_already_answered" ||
            error.code === "line_manual_reply_required"
          ? 409
          : 400;
      return c.json({ ok: false, error: error.code }, status);
    }
    throw error;
  }
});

app.post("/admin/reply-review/:id/decide", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }
  const body = await readJsonBody<{ decision?: unknown; actor?: unknown; edited_text?: unknown }>(c.req.raw);
  const decision = parseReviewDecision(body.decision);
  if (!decision) {
    return c.json({ ok: false, error: "invalid_decision" }, 400);
  }
  const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "admin";
  try {
    const item = await decideReplyReviewItem(c.env, c.env.DB, {
      id: c.req.param("id"),
      decision,
      actor,
      editedText: typeof body.edited_text === "string" ? body.edited_text : null
    });
    return c.json({ ok: true, item });
  } catch (error) {
    if (error instanceof ReplyReviewError) {
      const status = error.code === "review_freshness_unavailable"
        ? 503
        : error.code === "review_item_not_pending" || error.code === "review_already_answered"
          ? 409
          : 400;
      return c.json({ ok: false, error: error.code }, status);
    }
    throw error;
  }
});

app.get("/admin/there/conversations/:conversation_id/state", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }
  const state = await getReplyAuthorityState(c.env.DB, c.req.param("conversation_id"));
  return c.json({ ok: true, state });
});

app.post("/admin/there/conversations/:conversation_id/state", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }
  const body = await readJsonBody<{ status?: unknown; actor?: unknown; reason?: unknown; claimed_by?: unknown }>(c.req.raw);
  const status = parseReplyAuthorityStatus(body.status);
  if (!status) {
    return c.json({ ok: false, error: "invalid_status" }, 400);
  }
  const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "admin";
  const state = await setReplyAuthorityState(c.env.DB, {
    conversationId: c.req.param("conversation_id"),
    status,
    actor,
    claimedBy: typeof body.claimed_by === "string" && body.claimed_by.trim() ? body.claimed_by.trim() : actor,
    reason: typeof body.reason === "string" ? body.reason.trim() : null
  });
  return c.json({ ok: true, state });
});

app.get("/admin/there/reply-state", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const paused = await getThereAutoReplyPaused(c.env.DB);
  const priority = await getThereReplyPriorityValue(c.env.DB);
  const directReplyAllowlist = await getThereDirectReplyAllowlistValue(c.env.DB);
  return c.json({
    ok: true,
    key: "there_auto_reply_paused",
    value: paused ? "1" : "0",
    paused,
    priority,
    allowlist: priority,
    direct_reply_allowlist: directReplyAllowlist
  });
});

const updateThereReplyPriority = async (c: import("hono").Context<{ Bindings: Env }>) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ userIds?: unknown }>(c.req.raw);
  if (typeof body.userIds !== "string") {
    return c.json({ ok: false, error: "userIds_required" }, 400);
  }

  await setThereReplyPriority(c.env.DB, body.userIds);
  const priority = await getThereReplyPriorityValue(c.env.DB);
  return c.json({ ok: true, key: "there_reply_priority", value: priority, priority, allowlist: priority });
};

app.post("/admin/there/priority", updateThereReplyPriority);
// Backward-compatible route: the payload now updates priority only and never gates admission.
app.post("/admin/there/allowlist", updateThereReplyPriority);

app.post("/admin/there/direct-reply-allowlist", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);

  const body = await readJsonBody<{ userIds?: unknown }>(c.req.raw);
  if (typeof body.userIds !== "string") {
    return c.json({ ok: false, error: "userIds_required" }, 400);
  }
  await setThereDirectReplyAllowlist(c.env.DB, body.userIds);
  const value = await getThereDirectReplyAllowlistValue(c.env.DB);
  return c.json({ ok: true, key: "there_direct_reply_allowlist", value });
});

app.post("/admin/there/pause", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  await setThereAutoReplyPaused(c.env.DB, true);
  return c.json({ ok: true, value: "1", paused: true });
});

app.post("/admin/there/resume", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  await setThereAutoReplyPaused(c.env.DB, false);
  return c.json({ ok: true, value: "0", paused: false });
});

app.get("/admin/internal-line-ids", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const identities = await listInternalLineIdentities(c.env.DB);
  return c.json({ ok: true, key: "internal_line_ids", identities });
});

app.post("/admin/internal-line-ids", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ line_user_id?: unknown; label?: unknown; verified_by?: unknown; protected?: unknown }>(c.req.raw);
  try {
    const identities = await upsertInternalLineIdentity(c.env.DB, {
      lineUserId: typeof body.line_user_id === "string" ? body.line_user_id : "",
      label: typeof body.label === "string" ? body.label : "internal",
      verifiedBy: typeof body.verified_by === "string" ? body.verified_by : "admin",
      protected: typeof body.protected === "boolean" ? body.protected : null
    });
    return c.json({ ok: true, key: "internal_line_ids", identities });
  } catch (error) {
    if (error instanceof InternalIdentityInputError) {
      return c.json({ ok: false, error: error.code }, 400);
    }
    throw error;
  }
});

app.delete("/admin/internal-line-ids/:line_user_id", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  try {
    const body = await readJsonBody<{ confirm_line_user_id?: unknown; allow_protected?: unknown }>(c.req.raw);
    const identities = await removeInternalLineIdentity(c.env.DB, c.req.param("line_user_id"), {
      confirmLineUserId: typeof body.confirm_line_user_id === "string" ? body.confirm_line_user_id : null,
      allowProtected: body.allow_protected === true
    });
    return c.json({ ok: true, key: "internal_line_ids", identities });
  } catch (error) {
    if (error instanceof InternalIdentityInputError) {
      const status = error.code === "line_user_id_not_found" ? 404 : error.code === "protected_identity_requires_override" ? 409 : 400;
      return c.json({ ok: false, error: error.code }, status);
    }
    throw error;
  }
});

app.post("/admin/import-bookings", async (c) => {
  const unauthorized = requireOdinOrAdminToken(c.req.header("x-admin-token") ?? null, c.env);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  let xlsxBuffer: ArrayBuffer;
  try {
    xlsxBuffer = await readUploadedXlsx(c.req.raw);
  } catch (error) {
    return c.json(
      {
        ok: false,
        error: "invalid_upload",
        message: error instanceof Error ? error.message : "unknown error"
      },
      400
    );
  }

  try {
    const bookings = parseBookingsXlsx(xlsxBuffer);
    const importedAt = new Date().toISOString();
    const result = await importBookingsToStore(new D1BookingStore(c.env.DB), bookings, importedAt);
    const coverageFrom = (c.req.header("x-odin-coverage-from") ?? "").trim();
    const coverageTo = (c.req.header("x-odin-coverage-to") ?? "").trim();
    const validCoverage = /^\d{4}-\d{2}-\d{2}$/.test(coverageFrom) &&
      /^\d{4}-\d{2}-\d{2}$/.test(coverageTo) && coverageFrom <= coverageTo;
    if (validCoverage) {
      await c.env.DB
        .prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
        )
        .bind(
          "odin_booking_import_meta",
          JSON.stringify({
            imported_at: importedAt,
            coverage_from: coverageFrom,
            coverage_to: coverageTo,
            rows: bookings.length
          }),
          importedAt
        )
        .run();
    }
    // 回傳 D1 目前最遠入住日：給匯入器當「獨立真相源」交叉比對——
    // 若 D1 有、匯出檔沒有（且仍在要求區間內），代表端點悄悄截斷了。
    const maxRow = await c.env.DB
      .prepare("SELECT MAX(checkin_date) AS max_checkin FROM bookings")
      .first<{ max_checkin: string | null }>();
    return c.json({ ...result, max_checkin: maxRow?.max_checkin ?? null });
  } catch (error) {
    console.error("bookings.import.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return c.json(
      {
        ok: false,
        error: "import_failed",
        message: error instanceof Error ? error.message : "unknown error"
      },
      400
    );
  }
});

app.get("/admin/bookings/enrichment-needed", async (c) => {
  const unauthorized = requireOdinOrAdminToken(c.req.header("x-admin-token") ?? null, c.env);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);

  const requested = Number(c.req.query("limit") ?? 25);
  const records = await listBookingEnrichmentNeeded(
    c.env.DB,
    Number.isFinite(requested) ? requested : 25
  );
  return c.json({ ok: true, records });
});

app.post("/admin/bookings/enrichment", async (c) => {
  const unauthorized = requireOdinOrAdminToken(c.req.header("x-admin-token") ?? null, c.env);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);

  const body = await readJsonBody<{ records?: unknown }>(c.req.raw);
  if (!Array.isArray(body.records)) {
    return c.json({ ok: false, error: "invalid_enrichment_records" }, 400);
  }
  const result = await applyBookingEnrichments(c.env.DB, body.records as BookingEnrichment[]);
  return c.json({ ok: true, ...result });
});

app.post("/admin/booking-confirmations/:inquiry_id/verify", async (c) => {
  const unauthorized = requireBookingAdminToken(
    c.req.header("x-admin-token") ?? null,
    c.env
  );
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{
    order_query_artifact_id?: unknown;
    order_detail_artifact_id?: unknown;
    inventory_stays_artifact_id?: unknown;
    manual_approval?: unknown;
  }>(c.req.raw);

  try {
    const confirmation = await verifyBookingConfirmation(
      c.env.DB,
      c.env.BOOKING_EVIDENCE_HMAC_KEY,
      {
        inquiryId: c.req.param("inquiry_id"),
        orderQueryArtifactId:
          typeof body.order_query_artifact_id === "string"
            ? body.order_query_artifact_id
            : "",
        orderDetailArtifactId:
          typeof body.order_detail_artifact_id === "string"
            ? body.order_detail_artifact_id
            : "",
        inventoryStaysArtifactId:
          typeof body.inventory_stays_artifact_id === "string"
            ? body.inventory_stays_artifact_id
            : "",
        manualApproval: body.manual_approval === true
      }
    );
    return c.json({ ok: true, confirmation });
  } catch (error) {
    if (error instanceof BookingConfirmationError) {
      const status =
        error.code === "booking_evidence_not_configured"
          ? 500
          : error.code === "confirmation_request_not_found" ||
              error.code === "evidence_artifact_not_found"
          ? 404
          : error.code === "invalid_confirmation_input" ||
              error.code === "invalid_evidence_artifact" ||
              error.code === "manual_approval_required"
            ? 400
            : 409;
      return c.json({ ok: false, error: error.code, message: error.message }, status);
    }
    throw error;
  }
});

app.get("/admin/bookings", async (c) => {
  const role = resolveConsoleRole(c.req.header("x-admin-token") ?? null, c.env);
  if (!role) {
    return unauthorizedResponse();
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const bookings = await listBookings(c.env.DB, {
    checkinFrom: c.req.query("from") ?? c.req.query("checkin_from") ?? null,
    checkinTo: c.req.query("to") ?? c.req.query("checkin_to") ?? null,
    stayFrom: c.req.query("stay_from") ?? null,
    stayTo: c.req.query("stay_to") ?? null,
    source: c.req.query("source") ?? null,
    q: c.req.query("q") ?? null,
    limit: parseIntegerQuery(c.req.query("limit")),
    offset: parseIntegerQuery(c.req.query("offset"))
  });

  return c.json({
    ok: true,
    role,
    bookings: role === "viewer" ? redactDoorCodePresence(bookings) : bookings
  });
});

app.get("/admin/availability", async (c) => {
  const role = resolveConsoleRole(c.req.header("x-admin-token") ?? null, c.env);
  if (!role) {
    return unauthorizedResponse();
  }

  const from = c.req.query("from")?.trim() ?? "";
  const to = c.req.query("to")?.trim() ?? "";
  try {
    const availability = await fetchAvailabilityRange(from, to);
    c.header("Cache-Control", "private, max-age=30");
    return c.json({ ok: true, role, ...availability });
  } catch (error) {
    if (error instanceof AvailabilityInputError) {
      return c.json({ ok: false, error: error.code, message: error.message }, 400);
    }
    throw error;
  }
});

app.post("/admin/bookings", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);

  const body = await readJsonBody<Record<string, unknown>>(c.req.raw);
  const customerName = typeof body.customer_name === "string" ? body.customer_name.trim() : "";
  const checkinDate = typeof body.checkin_date === "string" ? body.checkin_date.trim() : "";
  if (!customerName || !checkinDate) {
    return c.json({ ok: false, error: "required_fields_missing", message: "客名與入住日為必填" }, 400);
  }
  const numberOrNull = (value: unknown): number | null => {
    if (value === "" || value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const booking = await createManualBooking(c.env.DB, {
    customer_name: customerName,
    customer_phone: typeof body.customer_phone === "string" ? body.customer_phone : null,
    checkin_date: checkinDate,
    checkout_date: typeof body.checkout_date === "string" ? body.checkout_date : null,
    building: typeof body.building === "string" ? body.building : null,
    room_type_raw: typeof body.room_type_raw === "string" ? body.room_type_raw : null,
    total_amount: numberOrNull(body.total_amount),
    amount_received: numberOrNull(body.amount_received),
    amount_unpaid: numberOrNull(body.amount_unpaid),
    customer_source: typeof body.customer_source === "string" ? body.customer_source : null,
    note: typeof body.note === "string" ? body.note : null
  });
  return c.json({ ok: true, booking }, 201);
});

app.get("/admin/console-summary", async (c) => {
  const role = resolveConsoleRole(c.req.header("x-admin-token") ?? null, c.env);
  if (!role) {
    return unauthorizedResponse();
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const summary = await buildConsoleSummary(c.env.DB);
  const namedPaymentRows = await addLineDisplayNames(
    c.env,
    c.env.DB,
    summary.pending_payments.map((payment) => ({
      conversation_id: payment.line_user_id
    }))
  );
  const paymentDisplayNames = new Map(
    namedPaymentRows.map((row) => [row.conversation_id, row.display_name] as const)
  );
  const namedSummary = {
    ...summary,
    checkin_delivery_configured: Boolean(c.env.CLEANING_GROUP_TARGET?.trim()),
    pending_payments: summary.pending_payments.map((payment) => ({
      ...payment,
      display_name: paymentDisplayNames.get(payment.line_user_id) ?? null
    }))
  };
  if (role === "viewer") {
    return c.json(redactConsoleSummaryForViewer(namedSummary));
  }

  return c.json({ ...namedSummary, role });
});

app.post("/admin/bookings/:order_no/meals", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<unknown>(c.req.raw);
  const parsed = parseBookingMealPatch(body);
  if (!parsed.ok) {
    return c.json({ ok: false, error: parsed.error, message: parsed.message }, 400);
  }

  const updated = await updateBookingMeals(c.env.DB, c.req.param("order_no"), parsed.patch);
  if (!updated) {
    return c.json({ ok: false, error: "booking_not_found" }, 404);
  }

  return c.json(updated);
});

app.post("/admin/there/deposit-reminder", async (c) => {
  const unauthorized = requireOdinOrAdminToken(c.req.header("x-admin-token") ?? null, c.env);
  if (unauthorized) {
    return unauthorized;
  }
  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }
  const body = await readJsonBody<{ order_no?: unknown; bind_to_prefix?: unknown }>(c.req.raw);
  const orderNo = typeof body.order_no === "string" ? body.order_no.trim() : "";
  if (!orderNo) {
    return c.json({ ok: false, error: "order_no_required" }, 400);
  }
  let booking = await findBookingByOrderNo(c.env.DB, orderNo);
  if (!booking) {
    return c.json({ ok: false, error: "booking_not_found" }, 404);
  }
  const priority = await getThereReplyPriority(c.env.DB);
  const prefix = typeof body.bind_to_prefix === "string" ? body.bind_to_prefix.trim() : "";
  if (!booking.line_user_id && prefix) {
    // 測試期綁定走前綴比對：完整識別碼只存在伺服器端，不經手任何本機腳本
    const match = priority.find((id) => id.startsWith(prefix));
    if (!match) {
      return c.json({ ok: false, error: "prefix_not_in_priority" }, 400);
    }
    booking = (await bindBookingLineUser(c.env.DB, orderNo, match)) ?? booking;
  }
  const result = await sendDepositReminder(c.env, booking);
  return c.json(result, result.ok ? 200 : 400);
});

app.post("/admin/bookings/:order_no/bind-line", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ line_user_id?: unknown }>(c.req.raw);
  if (typeof body.line_user_id !== "string" || body.line_user_id.trim().length === 0) {
    return c.json({ ok: false, error: "line_user_id_required" }, 400);
  }

  const updated = await bindBookingLineUser(c.env.DB, c.req.param("order_no"), body.line_user_id.trim());
  if (!updated) {
    return c.json({ ok: false, error: "booking_not_found" }, 404);
  }

  return c.json(updated);
});

app.post("/admin/bookings/:order_no/door-code", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ door_code?: unknown }>(c.req.raw);
  if (!Object.prototype.hasOwnProperty.call(body, "door_code") || typeof body.door_code !== "string") {
    return c.json({ ok: false, error: "door_code_required" }, 400);
  }

  const doorCode = body.door_code.trim() || null;
  const updated = await setBookingDoorCode(c.env.DB, c.req.param("order_no"), doorCode);
  if (!updated) {
    return c.json({ ok: false, error: "booking_not_found" }, 404);
  }

  return c.json(updated);
});

app.get("/admin/notification-log", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const date = c.req.query("date")?.trim() || taipeiDateString();
  if (!isNotificationDateString(date)) {
    return c.json({ ok: false, error: "invalid_date", message: "date must be YYYY-MM-DD" }, 400);
  }

  const logs = await listNotificationLog(c.env.DB, date);
  return c.json(logs);
});

app.get("/admin/notification-failures", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const summary = await getNotificationFailureSummary(c.env.DB, new Date(), 60);
  return c.json({ ok: true, ...summary });
});

app.post("/admin/notifications/run", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  const body = await readJsonBody<{ job?: unknown }>(c.req.raw);
  let cron: string;
  if (body.job === "daily") {
    cron = DAILY_NOTIFICATION_CRON;
  } else if (body.job === "door_code") {
    cron = DOOR_CODE_NOTIFICATION_CRON;
  } else if (body.job === "auto_dispatch") {
    const summary = await runAutoDispatchJob(c.env, new Date());
    if (!summary) {
      return c.json({ ok: false, error: "database_not_configured" }, 500);
    }
    return c.json(summary);
  } else {
    return c.json({ ok: false, error: "invalid_job", message: "job must be daily, door_code, or auto_dispatch" }, 400);
  }

  const summary = await handleScheduledNotification(cron, c.env, new Date());
  if (!summary) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  return c.json(summary);
});

app.post("/admin/notifications/test-push", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  const result = await sendManagerTestPush(c.env);
  if (!result.ok && result.error === "test_push_failed") {
    return c.json(result, 502);
  }

  return c.json(result);
});

app.post("/admin/notify-manager", async (c) => {
  const unauthorized = requireOdinOrAdminToken(c.req.header("x-admin-token") ?? null, c.env);
  if (unauthorized) {
    return unauthorized;
  }

  const body = await readJsonBody<{ text?: unknown }>(c.req.raw);
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > 2000) {
    return c.json({ ok: false, error: "invalid_text", message: "text must be 1-2000 characters" }, 400);
  }

  if (!c.env.MANAGER_NOTIFY_TARGET) {
    if (c.env.DB) {
      await recordNotificationNotConfigured(c.env.DB, {
        kind: "manager_manual",
        error: "MANAGER_NOTIFY_TARGET_not_configured",
        payloadPreview: text.slice(0, 500)
      });
    }
    return c.json({ ok: false, error: "manager_target_not_configured" });
  }

  try {
    if (!c.env.DB) {
      return c.json({ ok: false, error: "database_not_configured" }, 500);
    }
    const result = await sendReliableNotificationPush(c.env.DB, c.env, {
      orderNo: `manager_manual:${new Date().toISOString()}`,
      kind: "manager_manual",
      target: c.env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(text)],
      payloadPreview: text.slice(0, 500),
      dedupeSent: false
    });
    if (result.status !== "sent") {
      console.error("admin.notify_manager.push.failed", {
        error: result.error
      });
      return c.json({ ok: false, error: "manager_push_failed", push_status: result.pushStatus }, 502);
    }
    return c.json({ ok: true, push_status: result.pushStatus });
  } catch (error) {
    console.error("admin.notify_manager.push.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return c.json({ ok: false, error: "manager_push_failed" }, 502);
  }
});

app.get("/admin/payment-events", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const events = await listPaymentEvents(c.env.DB, c.req.query("status") ?? null);
  return c.json(events);
});

app.post("/admin/cleaning-dispatches/generate", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{
    order_no?: string;
    has_bbq?: unknown;
    has_breakfast?: unknown;
    dispatch_date?: string;
    building?: string;
  }>(c.req.raw);
  const orderNo = body.order_no?.trim();

  if (!orderNo) {
    return c.json({ ok: false, error: "order_no_required" }, 400);
  }

  if (typeof body.has_bbq !== "boolean" || typeof body.has_breakfast !== "boolean") {
    return c.json(
      {
        ok: false,
        error: "flags_required",
        message: "has_bbq and has_breakfast must be boolean"
      },
      400
    );
  }

  const booking = await findBookingByOrderNo(c.env.DB, orderNo);
  if (!booking) {
    return c.json({ ok: false, error: "booking_not_found", message: "order_no does not exist" }, 400);
  }

  try {
    const result = await createOrUpdateCleaningDispatchDraft(c.env.DB, booking, {
      orderNo,
      hasBbq: body.has_bbq,
      hasBreakfast: body.has_breakfast,
      dispatchDate: body.dispatch_date,
      building: body.building
    });
    return c.json(result.dispatch, result.created ? 201 : 200);
  } catch (error) {
    if (error instanceof CleaningDispatchInputError) {
      return c.json({ ok: false, error: error.code, message: error.message }, 400);
    }
    if (error instanceof CleaningTemplateError) {
      return c.json({ ok: false, error: error.code, message: error.message }, 400);
    }
    throw error;
  }
});

app.get("/admin/cleaning-dispatches", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const dispatches = await listCleaningDispatches(c.env.DB, c.req.query("status") ?? null);
  return c.json(dispatches);
});

app.post("/admin/checkin-requests/:id/confirm", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const body = await readJsonBody<{ order_no?: unknown; items?: unknown; actor?: unknown }>(c.req.raw);
  const items = Array.isArray(body.items) ? body.items.filter((item): item is string => typeof item === "string") : [];
  try {
    const request = await confirmCheckinRequest(c.env.DB, c.req.param("id"), {
      orderNo: typeof body.order_no === "string" ? body.order_no : "",
      items,
      actor: typeof body.actor === "string" ? body.actor : "console"
    });
    return c.json({ ok: true, request });
  } catch (error) {
    if (error instanceof CheckinRequestError) {
      const status = error.code === "not_found" ? 404 : error.code === "invalid_status" ? 409 : 400;
      return c.json({ ok: false, error: error.code, message: error.message }, status);
    }
    throw error;
  }
});

app.post("/admin/checkin-requests/:id/dismiss", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  try {
    await dismissCheckinRequest(c.env.DB, c.req.param("id"));
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof CheckinRequestError) {
      return c.json({ ok: false, error: error.code, message: error.message }, error.code === "not_found" ? 404 : 409);
    }
    throw error;
  }
});

app.post("/admin/checkin-requests/:id/send", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  if (!c.env.DB) return c.json({ ok: false, error: "database_not_configured" }, 500);
  const request = await findCheckinRequest(c.env.DB, c.req.param("id"));
  if (!request) return c.json({ ok: false, error: "not_found", message: "入住需求不存在" }, 404);
  if (request.status !== "confirmed") {
    return c.json({ ok: false, error: "request_not_confirmed", message: "請先確認需求與訂單，再提醒房務群" }, 409);
  }
  if (!request.order_no) {
    return c.json({ ok: false, error: "order_required", message: "請先綁定奧丁丁訂單編號" }, 400);
  }
  const messageText = buildCheckinRequestMessage(request);
  if (!c.env.CLEANING_GROUP_TARGET) {
    await recordNotificationNotConfigured(c.env.DB, {
      kind: "checkin_request",
      error: "CLEANING_GROUP_TARGET_not_configured",
      payloadPreview: messageText.slice(0, 500)
    });
    return c.json({ ok: false, error: "cleaning_group_not_configured", message: "房務群尚未設定" }, 503);
  }
  const sentAt = new Date().toISOString();
  const result = await sendReliableNotificationPush(c.env.DB, c.env, {
    orderNo: `checkin_request:${request.id}`,
    kind: "checkin_request",
    target: c.env.CLEANING_GROUP_TARGET,
    messages: [textMessage(messageText)],
    sentAt,
    payloadPreview: messageText.slice(0, 500)
  });
  if (result.status === "already_sent") {
    await markCheckinRequestSent(c.env.DB, request.id, sentAt);
    return c.json({ ok: true, sent: false, already_sent: true });
  }
  if (result.status !== "sent") {
    return c.json({ ok: false, error: "checkin_request_push_failed", detail: result.error }, 502);
  }
  await markCheckinRequestSent(c.env.DB, request.id, sentAt);
  return c.json({ ok: true, sent: true });
});

app.get("/admin/line-groups", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const groups = await listLineGroups(c.env.DB);
  return c.json(groups);
});

app.get("/admin/draft-inquiries", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const status = c.req.query("status")?.trim() || "pending";
  const inquiries = await listDraftInquiries(c.env.DB, status);
  return c.json(inquiries);
});

app.post("/admin/draft-inquiries/:id/close", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const result = await closeDraftInquiryByCode(c.env.DB, c.req.param("id"), { minPrefixLength: 8 });
  if (result.ok) {
    return c.json(result);
  }

  if (result.code === "invalid_id") {
    return c.json({ ok: false, error: result.code, message: result.message }, 400);
  }

  if (result.code === "draft_inquiry_not_found") {
    return c.json({ ok: false, error: result.code, message: result.message }, 404);
  }

  if (result.code === "draft_inquiry_ambiguous") {
    return c.json(
      { ok: false, error: result.code, message: result.message, match_count: result.match_count },
      409
    );
  }

  return c.json(
    { ok: false, error: result.code, message: result.message, id: result.id, status: result.status },
    409
  );
});

app.get("/admin/owner-submissions", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const submissions = await listOwnerSubmissions(c.env.DB, c.req.query("status") ?? "new");
  return c.json(submissions);
});

app.get("/admin/cleaning-summary", async (c) => {
  const role = resolveConsoleRole(c.req.header("x-admin-token") ?? null, c.env);
  if (!role) {
    return unauthorizedResponse();
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const date = c.req.query("date")?.trim() || currentTaipeiDateString();
  if (!isIsoDateString(date)) {
    return c.json({ ok: false, error: "invalid_date", message: "date must be YYYY-MM-DD" }, 400);
  }

  const summary = await buildCleaningSummary(c.env.DB, date);
  return c.json({ ...summary, role });
});

app.post("/admin/cleaning-dispatches/:id/send", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const dispatch = await findCleaningDispatch(c.env.DB, c.req.param("id"));
  if (!dispatch || dispatch.status !== "draft") {
    return c.json(
      {
        ok: false,
        error: "dispatch_not_draft",
        message: "cleaning dispatch does not exist or is not draft"
      },
      400
    );
  }

  if (!c.env.CLEANING_GROUP_TARGET) {
    await recordNotificationNotConfigured(c.env.DB, {
      kind: "cleaning_dispatch",
      error: "CLEANING_GROUP_TARGET_not_configured",
      payloadPreview: dispatch.message_text.slice(0, 500)
    });
    return c.json({
      ok: false,
      error: "cleaning_group_not_configured",
      message: "cleaning dispatch was not sent: CLEANING_GROUP_TARGET_not_configured"
    });
  }

  try {
    const sentAt = new Date().toISOString();
    const result = await sendReliableNotificationPush(c.env.DB, c.env, {
      orderNo: dispatch.order_no,
      kind: "cleaning_dispatch",
      target: c.env.CLEANING_GROUP_TARGET,
      messages: [textMessage(dispatch.message_text)],
      sentAt,
      payloadPreview: dispatch.message_text.slice(0, 500)
    });
    if (result.status !== "sent") {
      if (result.status === "already_sent") {
        return c.json({
          ok: false,
          sent: false,
          already_sent: true,
          error: "cleaning_dispatch_already_sent",
          message: "cleaning dispatch was not sent again because notification_log already records a successful send"
        });
      }
      console.error("cleaning.dispatch.push.failed", {
        id: dispatch.id,
        error: result.error
      });
      return c.json({ ok: false, error: "cleaning_push_failed" }, 502);
    }
    try {
      await markCleaningDispatchSent(c.env.DB, dispatch.id, sentAt);
    } catch (error) {
      console.error("cleaning.dispatch.mark_sent_failed_after_push", {
        id: dispatch.id,
        message: error instanceof Error ? error.message : "unknown error"
      });
      return c.json({ ok: true, sent: true, mark_sent_failed: true, dispatch });
    }
  } catch (error) {
    console.error("cleaning.dispatch.push.failed", {
      id: dispatch.id,
      message: error instanceof Error ? error.message : "unknown error"
    });
    return c.json({ ok: false, error: "cleaning_push_failed" }, 502);
  }

  const updated = await findCleaningDispatch(c.env.DB, dispatch.id);
  return c.json(updated);
});

app.post("/admin/payment-events/:id/confirm", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{
    order_no?: string;
    payment_status?: string;
    note?: string;
    confirmed_by?: string;
  }>(c.req.raw);
  const orderNo = body.order_no?.trim();
  if (!orderNo) {
    return c.json({ ok: false, error: "order_no_required" }, 400);
  }

  try {
    const result = await confirmPaymentEvent(c.env.DB, {
      id: c.req.param("id"),
      orderNo,
      paymentStatus: body.payment_status,
      note: body.note,
      confirmedBy: body.confirmed_by,
      confirmedAt: new Date().toISOString()
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof PaymentEventError) {
      return c.json({ ok: false, error: error.code, message: error.message }, 400);
    }
    throw error;
  }
});

app.post("/admin/payment-events/:id/reject", async (c) => {
  const unauthorized = requireAdminToken(c.req.header("x-admin-token") ?? null, c.env.ADMIN_API_TOKEN);
  if (unauthorized) {
    return unauthorized;
  }

  if (!c.env.DB) {
    return c.json({ ok: false, error: "database_not_configured" }, 500);
  }

  const body = await readJsonBody<{ note?: string }>(c.req.raw);

  try {
    const paymentEvent = await rejectPaymentEvent(c.env.DB, {
      id: c.req.param("id"),
      note: body.note
    });
    return c.json(paymentEvent);
  } catch (error) {
    if (error instanceof PaymentEventError) {
      return c.json({ ok: false, error: error.code, message: error.message }, 400);
    }
    throw error;
  }
});

function requireAdminToken(providedToken: string | null, expectedToken: string | undefined): Response | null {
  if (!expectedToken || !providedToken || providedToken !== expectedToken) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  return null;
}

function requirePc2LocalMaintenanceRequest(request: Request, env: Env): Response | null {
  const unauthorized = requireAdminToken(request.headers.get("x-admin-token"), env.ADMIN_API_TOKEN);
  if (unauthorized) return unauthorized;
  const hostname = new URL(request.url).hostname;
  if (
    (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]")
  ) {
    return Response.json({ ok: false, error: "pc2_local_only" }, { status: 403 });
  }
  return null;
}

function splitPc2ShadowImportStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inString = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    if (char === "'") {
      current += char;
      if (inString && sql[index + 1] === "'") {
        current += sql[index + 1];
        index += 1;
      } else {
        inString = !inString;
      }
      continue;
    }
    if (char === ";" && !inString) {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = "";
      continue;
    }
    current += char;
  }
  if (inString) return [];
  const trailing = current.trim();
  if (trailing) statements.push(trailing);
  return statements;
}

function isAllowedPc2ShadowStatement(statement: string): boolean {
  const normalized = statement.replace(/\s+/g, " ").trim().toUpperCase();
  return [
    "INSERT INTO REPLY_REVIEW_ITEMS ",
    "INSERT INTO CHECKIN_REQUESTS ",
    "INSERT OR IGNORE INTO CHECKIN_REQUEST_SOURCES ",
    "INSERT INTO CONSOLE_SHADOW_MESSAGES ",
    "INSERT OR IGNORE INTO THERE_INBOX ",
    "INSERT OR REPLACE INTO CONSOLE_SHADOW_SCANS ",
    "UPDATE CHECKIN_REQUESTS SET ",
    "UPDATE REPLY_REVIEW_ITEMS SET ",
    "UPDATE THERE_INBOX SET "
  ].some((prefix) => normalized.startsWith(prefix));
}

function requireOdinOrAdminToken(
  providedToken: string | null,
  env: Pick<Env, "ADMIN_API_TOKEN" | "ODIN_IMPORT_TOKEN">
): Response | null {
  if (
    !providedToken ||
    !(
      (env.ODIN_IMPORT_TOKEN && providedToken === env.ODIN_IMPORT_TOKEN) ||
      (env.ADMIN_API_TOKEN && providedToken === env.ADMIN_API_TOKEN)
    )
  ) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  return null;
}

type BookingAuthEnv = Pick<
  Env,
  | "ADMIN_API_TOKEN"
  | "ODIN_IMPORT_TOKEN"
  | "BOOKING_EVIDENCE_TOKEN"
  | "THERE_BRIDGE_TOKEN"
  | "VIEWER_API_TOKEN"
>;

function bookingAuthConfigurationError(env: BookingAuthEnv): Response | null {
  const configuredTokens = [
    env.ADMIN_API_TOKEN,
    env.ODIN_IMPORT_TOKEN,
    env.BOOKING_EVIDENCE_TOKEN,
    env.THERE_BRIDGE_TOKEN,
    env.VIEWER_API_TOKEN
  ].filter((token): token is string => Boolean(token));
  if (new Set(configuredTokens).size !== configuredTokens.length) {
    return Response.json(
      { ok: false, error: "booking_auth_configuration_invalid" },
      { status: 500 }
    );
  }
  return null;
}

function requireBookingBridgeToken(
  providedToken: string | null,
  env: BookingAuthEnv
): Response | null {
  return (
    bookingAuthConfigurationError(env) ??
    requireBridgeToken(providedToken, env.THERE_BRIDGE_TOKEN)
  );
}

function requireBookingEvidenceToken(
  providedToken: string | null,
  env: BookingAuthEnv
): Response | null {
  return (
    bookingAuthConfigurationError(env) ??
    requireBridgeToken(providedToken, env.BOOKING_EVIDENCE_TOKEN)
  );
}

function requireBookingAdminToken(
  providedToken: string | null,
  env: BookingAuthEnv
): Response | null {
  return (
    bookingAuthConfigurationError(env) ??
    requireAdminToken(providedToken, env.ADMIN_API_TOKEN)
  );
}

export function resolveConsoleRole(providedToken: string | null, env: Pick<Env, "ADMIN_API_TOKEN" | "VIEWER_API_TOKEN">): ConsoleRole | null {
  if (!providedToken) {
    return null;
  }

  if (env.ADMIN_API_TOKEN && providedToken === env.ADMIN_API_TOKEN) {
    return "admin";
  }

  if (env.VIEWER_API_TOKEN && providedToken === env.VIEWER_API_TOKEN) {
    return "viewer";
  }

  return null;
}

function unauthorizedResponse(): Response {
  return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
}

function parseIntegerQuery(value: string | undefined): number | null {
  if (!value?.trim()) {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseReplyAuthorityStatus(value: unknown): ReplyAuthorityStatus | null {
  return value === "auto" || value === "human" || value === "hold" ? value : null;
}

function parseReviewDecision(value: unknown): ReviewDecision | null {
  return value === "send_as_is" || value === "send_edited" || value === "reject_to_human" ? value : null;
}

function parseReplyReviewDraftInputs(value: unknown): ReplyReviewDraftInput[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const items: ReplyReviewDraftInput[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") {
      return null;
    }
    const item = candidate as Record<string, unknown>;
    if (
      typeof item.conversation_id !== "string" ||
      !item.conversation_id.trim() ||
      typeof item.source_message_id !== "string" ||
      !item.source_message_id.trim() ||
      typeof item.source_text !== "string" ||
      typeof item.draft_text !== "string" ||
      !item.draft_text.trim() ||
      typeof item.draft_kind !== "string" ||
      !item.draft_kind.trim()
    ) {
      return null;
    }
    items.push({
      conversationId: item.conversation_id.trim(),
      sourceMessageId: item.source_message_id.trim(),
      sourceText: item.source_text,
      draftText: item.draft_text,
      draftKind: item.draft_kind.trim()
    });
  }
  return items;
}

const replyReviewHtml = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>回覆審核</title><style>
*{box-sizing:border-box}body{margin:0;background:#f6f7f8;color:#17231d;font-family:"Noto Sans TC","Microsoft JhengHei",sans-serif}
main{max-width:980px;margin:auto;padding:18px}.top{display:flex;gap:10px;align-items:center;position:sticky;top:0;z-index:5;background:#f6f7f8;padding:12px 0;border-bottom:1px solid #dfe8e2}
h1{font-size:24px;margin:0 auto 0 0}.token{width:220px}.actor{width:140px}input,textarea{border:1px solid #cfdad2;border-radius:8px;padding:9px;font:inherit}
button{border:0;border-radius:8px;padding:9px 12px;font-weight:800;cursor:pointer;background:#06c755;color:#fff}.secondary{background:#fff;color:#17231d;border:1px solid #cfdad2}.danger{background:#c0262c}
.statuses{display:flex;gap:8px;overflow-x:auto;padding:14px 0 6px;scrollbar-width:thin;-webkit-overflow-scrolling:touch}.status{flex:0 0 auto;border:1px solid #dfe8e2;background:#fff;color:#526158;border-radius:99px}.status.active{border-color:#8ed3a7;background:#dff8e7;color:#087c34}.badge{display:inline-block;margin-left:5px;padding:2px 6px;border-radius:99px;background:#edf3ef;font-size:12px}
.list{padding-bottom:40vh}.item{width:100%;background:#fff;border:1px solid #dfe8e2;border-radius:12px;margin:14px 0;padding:14px}.meta{font-size:12px;color:#6b776f}.grid{display:grid;grid-template-columns:1fr;gap:10px;margin-top:10px}
.box{background:#f8faf8;border:1px solid #e6eee9;border-radius:8px;padding:10px;white-space:pre-wrap}.draft,.review-note,.review-reject-reason{width:100%;max-height:50vh;overflow-y:hidden;margin-top:6px;resize:vertical}.draft{min-height:140px}.review-note,.review-reject-reason{min-height:64px}.review-reject-reason-wrap{margin-top:10px;padding:10px;border:1px solid #f3c7ca;border-radius:10px;background:#fff7f7}.review-reject-reason-wrap .label{color:#c0262c}.readonly-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-top:10px}.readonly-grid>div{background:#f8faf8;border-radius:8px;padding:9px}.label{display:block;font-size:11px;color:#6b776f}.value{display:block;margin-top:3px;font-weight:700;white-space:pre-wrap}.actions{position:static;display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.notice{margin:10px 0;color:#c0262c}
.sent-review-notice{margin:10px 0 0;padding:14px 16px;border:1px solid #f1c674;border-left:5px solid #d99018;border-radius:12px;background:#fff8e8;color:#6f4308;font-size:14px;font-weight:700;line-height:1.65}.sent-card{padding:18px}.sent-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.sent-guest{font-size:24px;font-weight:950;line-height:1.3;overflow-wrap:anywhere}.sent-time{margin-top:5px;color:#6b776f;font-size:14px}.sent-delivery{flex:0 0 auto;padding:7px 10px;border-radius:99px;background:#e7f3ff;color:#245c8d;font-size:13px;font-weight:850}.sent-content-label{margin-top:16px}.sent-message{margin-top:7px;padding:14px;border-radius:10px;background:#f6f8f7;font-size:16px;line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere}
.review-note-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:end}.review-note-row button{min-height:44px;white-space:nowrap}
@media(min-width:760px){.grid{grid-template-columns:1fr 1fr}}@media(max-width:759px){main{padding:12px}.top{flex-wrap:wrap}.top h1{width:100%}.token{flex:1 1 180px}.actor{flex:1 1 100px}.readonly-grid{grid-template-columns:1fr}.actions button{flex:1 1 calc(50% - 8px);min-height:44px}.sent-card{width:100%;padding:16px}.sent-head{display:block}.sent-delivery{display:inline-block;margin-top:10px}.sent-guest{font-size:23px}.sent-message{padding:13px}}
@media(max-width:759px){.actions button{flex:1 1 calc(33.333% - 8px);padding:9px 5px}}
</style></head><body><main><div class="top"><h1>回覆審核</h1><input id="token" class="token" type="password" placeholder="通行碼"><input id="actor" class="actor" placeholder="記名" value="管家"><button id="load">刷新</button></div><div id="notice" class="notice"></div><div id="statuses" class="statuses" role="tablist" aria-label="回覆狀態"></div><div id="sentNotice"></div><div id="list" class="list"></div></main>
<script>
(function(){var statuses=${JSON.stringify(replyReviewStatuses)},status="pending",counts={},items=[],activeField=null,token=localStorage.getItem("bnb-console-token")||"",actor="管家",list=document.getElementById("list");document.getElementById("token").value=token;document.getElementById("actor").oninput=function(){actor=this.value.trim()||"管家"};document.getElementById("token").oninput=function(){token=this.value.trim();localStorage.setItem("bnb-console-token",token)};document.getElementById("load").onclick=load;document.getElementById("statuses").onclick=statusClick;list.onclick=click;list.addEventListener("input",function(e){if(isReviewField(e.target))autoGrow(e.target)});list.addEventListener("focusin",function(e){if(!isReviewField(e.target))return;activeField=e.target;centerField(activeField)});list.addEventListener("focusout",function(e){if(e.target===activeField)activeField=null});if(window.visualViewport)window.visualViewport.addEventListener("resize",function(){if(activeField)setTimeout(function(){if(activeField)centerField(activeField)},80)});renderStatuses();if(token)load();
async function api(path,opt,retry){opt=opt||{};var h=new Headers(opt.headers||{});h.set("x-admin-token",token);if(opt.body)h.set("content-type","application/json");var r=await fetch(path,{method:opt.method||"GET",headers:h,body:opt.body});if(!r.ok&&[502,503,504].indexOf(r.status)>=0&&retry!==false){await new Promise(function(resolve){setTimeout(resolve,1200)});return api(path,opt,false)}if(!r.ok){var ct=String(r.headers.get("content-type")||"").toLowerCase(),message="後臺暫時重新連線中，請稍後重試。";if(ct.indexOf("application/json")>=0){try{var payload=await r.json();message=payload.message||payload.error||message}catch(_){}}else if(r.status<500){var body=(await r.text()).trim();if(body&&body.charAt(0)!=="<")message=body.slice(0,300)}throw new Error(message)}return r}
async function load(){note("");try{var order=["pending","approved"];if(order.indexOf(status)<0)order.push(status);for(var i=0;i<order.length;i++){var value=order[i],payload=await (await api("/admin/reply-review?status="+encodeURIComponent(value))).json(),rows=payload.items||[];counts[value]=(payload.truncated?rows.length+"+":rows.length);if(value===status)items=rows}render()}catch(e){note(e.message)}}
async function loadStatus(next){if(!statuses.some(function(s){return s.value===next}))return;note("");try{var response=await api("/admin/reply-review?status="+encodeURIComponent(next)),payload=await response.json();status=next;items=payload.items||[];counts[status]=(payload.truncated?items.length+"+":items.length);render()}catch(e){note(e.message)}}
function statusClick(e){var button=e.target.closest("button[data-status]");if(button)loadStatus(button.dataset.status)}function render(){renderStatuses();document.getElementById("sentNotice").innerHTML=sentReviewNotice();list.innerHTML=items.map(row).join("")||'<div class="item">目前沒有「'+esc(statusLabel(status))+'」回覆</div>';requestAnimationFrame(initDrafts)}
function renderStatuses(){document.getElementById("statuses").innerHTML=statuses.map(function(s){var active=s.value===status;return '<button type="button" class="status'+(active?' active':'')+'" data-status="'+esc(s.value)+'" role="tab" aria-selected="'+(active?'true':'false')+'">'+esc(s.label)+'<span class="badge">'+(counts[s.value]==null?"—":esc(String(counts[s.value])))+'</span></button>'}).join("")}function statusLabel(value){var found=statuses.find(function(s){return s.value===value});return found?found.label:String(value||"—")}
function sentReviewNotice(){return status==="sent"?'<div class="sent-review-notice" role="note">以下是系統已發出的訊息。若您先前已親自回覆過同一位客人，客人可能收到重複訊息，建議您親自致意。</div>':""}
function guestLabel(x){var id=String(x.conversation_id||""),tail=id.slice(-6)||"—",name=String(x.display_name||"").trim();return esc(name?name+"（"+tail+"）":tail)}
function lineDeliveryStatus(value){var code=Number(value);if(value==null||value==="")return "未回報";return code>=200&&code<300?"LINE 已接受（"+code+"）":"發送異常（LINE "+String(value)+"）"}
function formatReviewTime(value){if(!value)return "—";var date=new Date(value);return isNaN(date.getTime())?String(value):date.toLocaleString("zh-TW",{timeZone:"Asia/Taipei",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"})}
function row(x){var itemStatus=String(x.status||status),pending=itemStatus==="pending",draft=String(x.draft_text||""),head='<div class="meta"><b>暱稱 · '+guestLabel(x)+'</b> · '+esc(statusLabel(itemStatus))+' · 狀態 '+esc(x.conversation_status||"auto")+(x.claimed_by?' · 接手 '+esc(x.claimed_by):'')+'</div>',source='<div><b>客人訊息摘要</b><div class="box">'+esc(x.customer_text||x.source_text||"")+'</div></div>';if(pending)return '<section class="item" data-id="'+esc(x.id)+'">'+head+'<div class="grid">'+source+'<div><b>AI小幫手草稿</b><textarea class="draft" data-original="'+esc(draft)+'">'+esc(draft)+'</textarea><b>備註</b><textarea class="review-note" rows="2" placeholder="輸入要直接回覆客人的內容">'+esc(x.annotation||"")+'</textarea></div></div><div class="actions"><button data-a="approve">可</button><button class="danger" data-a="reject">不可</button><button class="secondary" data-a="send-note">送出備註</button></div><div class="review-reject-reason-wrap"><span class="label">不可原因（必填）</span><textarea class="review-reject-reason" rows="2" placeholder="例如：業主已人工回覆、LINE 已自動回覆、客人僅致謝無須回覆"></textarea></div></section>';if(itemStatus==="sent")return '<section class="item sent-card" data-status="sent"><div class="sent-head"><div><span class="label">客人暱稱</span><div class="sent-guest">'+guestLabel(x)+'</div><div class="sent-time"><b>發出時間</b> · '+esc(formatReviewTime(x.sent_at))+'</div></div><div class="sent-delivery"><span class="label">送達狀態</span>'+esc(lineDeliveryStatus(x.line_status))+'</div></div><span class="label sent-content-label">發出內容</span><div class="sent-message">'+esc(x.final_text||x.draft_text||"—")+'</div></section>';return '<section class="item" data-status="'+esc(itemStatus)+'">'+head+'<div class="grid">'+source+'<div><b>最終稿</b><div class="box">'+esc(x.final_text||x.draft_text||"—")+'</div></div></div><div class="readonly-grid"><div><span class="label">批核時間</span><span class="value">'+esc(x.decided_at||"—")+'</span></div><div><span class="label">批核人</span><span class="value">'+esc(x.decided_by||"—")+'</span></div><div><span class="label">'+(itemStatus==="rejected"?"不可原因":"備註")+'</span><span class="value">'+esc(x.annotation||"—")+'</span></div><div><span class="label">送達碼</span><span class="value">'+esc(x.line_status==null?"—":String(x.line_status))+'</span></div></div></section>'}
async function click(e){var b=e.target.closest("button[data-a]");if(!b)return;var item=b.closest("[data-id]"),id=item.dataset.id,draft=item.querySelector(".draft"),annotation=item.querySelector(".review-note").value.trim(),rejectReason=item.querySelector(".review-reject-reason").value.trim();try{b.disabled=true;if(b.dataset.a==="send-note"){if(!annotation)throw new Error("請先輸入要送給客人的備註");await api("/admin/reply-review/"+encodeURIComponent(id)+"/decide-send",{method:"POST",body:JSON.stringify({actor:actor,action:"approve",edited_text:annotation,annotation:"備註直接送出"})})}else{if(b.dataset.a==="reject"&&annotation)throw new Error("備註有內容時請按「送出備註」；若要進入不可區域，請先清空備註");if(b.dataset.a==="reject"&&!rejectReason)throw new Error("請先填寫不可原因");var payload={actor:actor,annotation:b.dataset.a==="reject"?rejectReason:annotation};if(b.dataset.a==="approve"&&draft.value!==draft.dataset.original)payload.edited_text=draft.value;await api("/admin/reply-review/"+encodeURIComponent(id)+(b.dataset.a==="approve"?"/approve":"/reject"),{method:"POST",body:JSON.stringify(payload)})}await load()}catch(ex){note(ex.message)}finally{b.disabled=false}}
function isReviewField(field){return Boolean(field&&field.matches&&field.matches(".draft,.review-note,.review-reject-reason"))}function viewportHeight(){return window.visualViewport&&window.visualViewport.height||window.innerHeight||800}function autoGrow(field,height){var limit=Math.max(1,Math.floor(Number(height||viewportHeight())*.5));field.style.height="auto";field.style.height=Math.min(field.scrollHeight,limit)+"px";field.style.overflowY=field.scrollHeight>limit?"auto":"hidden"}function centerField(field){field.scrollIntoView({block:"center",behavior:"smooth"})}function initDrafts(){list.querySelectorAll(".draft,.review-note,.review-reject-reason").forEach(function(field){autoGrow(field)})}
function note(t){document.getElementById("notice").textContent=t}function esc(v){return String(v==null?"":v).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
})();</script></body></html>`;

function redactConsoleSummaryForViewer(summary: Awaited<ReturnType<typeof buildConsoleSummary>>): Awaited<ReturnType<typeof buildConsoleSummary>> & { role: "viewer" } {
  return {
    ...summary,
    role: "viewer",
    checkins_today: redactDoorCodes(summary.checkins_today),
    checkouts_today: redactDoorCodes(summary.checkouts_today),
    missing_door_codes: redactDoorCodes(summary.missing_door_codes)
  };
}

function redactDoorCodes<T extends { door_code: string | null }>(rows: T[]): T[] {
  return rows.map((row) => ({
    ...row,
    door_code: null
  }));
}

function redactDoorCodePresence<T extends { door_code: string | null }>(rows: T[]): T[] {
  return rows.map((row) => ({
    ...row,
    door_code: row.door_code?.trim() ? "有" : "無"
  }));
}

function requireBridgeToken(providedToken: string | null, expectedToken: string | undefined): Response | null {
  if (!expectedToken || !providedToken || providedToken !== expectedToken) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  return null;
}

async function readUploadedXlsx(request: Request): Promise<ArrayBuffer> {
  const contentType = request.headers.get("content-type") ?? "";

  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const candidate = form.get("file") ?? form.get("xlsx") ?? firstFile(form);
    if (!(candidate instanceof File)) {
      throw new Error("multipart upload must include a file");
    }
    return candidate.arrayBuffer();
  }

  const buffer = await request.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw new Error("request body is empty");
  }
  return buffer;
}

function firstFile(form: FormData): File | string | null {
  for (const value of form.values()) {
    if (value instanceof File) {
      return value;
    }
  }

  return null;
}

function parseBookingMealPatch(
  body: unknown
):
  | { ok: true; patch: BookingMealPatch }
  | { ok: false; error: "invalid_meals_body"; message: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      error: "invalid_meals_body",
      message: "body must be a JSON object"
    };
  }

  const input = body as Record<string, unknown>;
  const patch: BookingMealPatch = {};

  if (Object.prototype.hasOwnProperty.call(input, "has_bbq")) {
    const value = normalizeMealFlag(input.has_bbq);
    if (value === undefined) {
      return {
        ok: false,
        error: "invalid_meals_body",
        message: "has_bbq must be boolean or null"
      };
    }
    patch.has_bbq = value;
  }

  if (Object.prototype.hasOwnProperty.call(input, "has_breakfast")) {
    const value = normalizeMealFlag(input.has_breakfast);
    if (value === undefined) {
      return {
        ok: false,
        error: "invalid_meals_body",
        message: "has_breakfast must be boolean or null"
      };
    }
    patch.has_breakfast = value;
  }

  if (Object.prototype.hasOwnProperty.call(input, "breakfast_count")) {
    const value = normalizeBreakfastCount(input.breakfast_count);
    if (value === undefined) {
      return {
        ok: false,
        error: "invalid_meals_body",
        message: "breakfast_count must be a non-negative integer or null"
      };
    }
    patch.breakfast_count = value;
  }

  return { ok: true, patch };
}

function normalizeMealFlag(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }

  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }

  return undefined;
}

function normalizeBreakfastCount(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }

  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }

  return undefined;
}

async function readJsonBody<T>(request: Request): Promise<T> {
  const text = await request.text();
  if (!text.trim()) {
    return {} as T;
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new InvalidJsonBodyError();
    }
    throw error;
  }
}

class InvalidJsonBodyError extends Error {
  constructor() {
    super("request body is not valid JSON");
  }
}

export async function scheduled(controller: ScheduledController, env: Env): Promise<void> {
  if (env.LOCAL_PRIMARY_MODE === "1") {
    console.log("scheduled.skipped", { reason: "pc2_local_primary" });
    return;
  }
  if (controller.cron === INBOX_RETRY_CRON) {
    await runMinuteCronTasks(env, new Date());
    return;
  }

  if (controller.cron === AUTO_DISPATCH_CRON) {
    await runScheduledStep("auto_dispatch", () => runAutoDispatchJob(env));
    return;
  }

  await handleScheduledNotification(controller.cron, env);
}

async function runMinuteCronTasks(env: Env, now: Date): Promise<void> {
  if (env.LINE_WORKFLOW_ENABLED === "1") {
    await runScheduledStep("workflow_process", () => processWorkflow(env));
    // Sending remains an explicit admin operation during the pilot.
  }
  await runScheduledStep("inbox_retry", () => runInboxRetry(env));
  if (env.DB) {
    await runScheduledStep("reply_review_shadow_reconcile", async () => {
      const repaired = await reconcileSupersededShadowReviewItems(env.DB!);
      if (repaired > 0) {
        console.log("reply_authority.shadow_reconciled", { repaired });
      }
    });
  }
  await runScheduledStep("watchdog_scan", () => runWatchdogScan(env, now));
  await runScheduledStep("minute_fixed_triggers", () => runMinuteFixedTriggers(env, now));
}

async function runMinuteFixedTriggers(env: Env, now: Date): Promise<void> {
  const { hour, minute } = taipeiTimeParts(now);
  const date = taipeiDateString(now);
  const sentAt = now.toISOString();

  if (hour === 9 && minute === 0) {
    if (!env.DB) {
      console.error("notification.import_reminder.skipped", {
        date,
        reason: "database_not_configured"
      });
      return;
    }
    const status = await sendImportReminderIfNeeded(env.DB, env, { date, sentAt });
    console.log("notification.import_reminder.morning", { date, status });
    return;
  }

  if (hour === 18 && minute === 0) {
    await handleScheduledNotification(DAILY_NOTIFICATION_CRON, env, now);
    if (!env.DB) {
      console.error("notification.import_reminder.evening.skipped", {
        date,
        reason: "database_not_configured"
      });
      return;
    }
    const status = await sendImportReminderIfNeeded(env.DB, env, {
      date,
      sentAt,
      orderNo: `import_reminder:${date}:evening`,
      messageText: [
        "民宿營運中台匯入提醒（晚間加急）",
        `日期：${date}`,
        "今日仍未匯入奧丁丁訂單，請立即手動下載 xlsx 並匯入。"
      ].join("\n")
    });
    console.log("notification.import_reminder.evening", { date, status });
  }
}

async function runScheduledStep(name: string, action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error("scheduled.step.failed", {
      name,
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
}

function taipeiTimeParts(now: Date): { hour: number; minute: number } {
  const taipei = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return {
    hour: taipei.getUTCHours(),
    minute: taipei.getUTCMinutes()
  };
}

const worker: ExportedHandler<Env> = {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled
};

export { app };
export default worker;
