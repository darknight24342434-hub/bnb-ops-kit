import type { Env } from "../config";
import { lineEventTimestampIso } from "../cleaningReports";
import { textMessage } from "../line/client";
import type { LineMessageEvent, WaitUntilContext } from "../line/router";
import { recordNotificationNotConfigured, sendReliableNotificationPush, type NotificationDeliveryStatus } from "../notifications";
import { createPaymentEvent } from "../paymentEvents";
import { enqueueAndProcess } from "../thereInbox";
import type { HandlerResult } from "./message";

export async function handleImageMessage(
  event: LineMessageEvent,
  env: Env,
  ctx?: WaitUntilContext
): Promise<HandlerResult> {
  console.log("line.image.received", {
    messageId: event.message.id,
    sourceType: event.source?.type
  });

  // 匯款查帳流程不動：1:1 圖片一律記一筆 payment_event 並通知管家（供後台對帳）。
  if (env.DB && event.source?.userId && event.message.id) {
    const paymentEventId = crypto.randomUUID();

    try {
      const paymentEvent = await createPaymentEvent(env.DB, {
        id: paymentEventId,
        lineUserId: event.source.userId,
        imageMessageId: event.message.id,
        receivedAt: new Date().toISOString()
      });

      if (paymentEvent.id === paymentEventId) {
        await notifyManager(env, paymentEventId);
      }
    } catch (error) {
      if (env.DB) {
      await recordPaymentEventNotificationFailure(env.DB, {
        status: "failed",
        target: event.source.userId,
        error: `payment_event_create_failed:${normalizePaymentNotificationError(error)}`,
        paymentEventId,
        imageMessageId: event.message.id
        });
      }
      console.error("payment_event.create.failed", {
        message: error instanceof Error ? error.message : "unknown error"
      });
    }
  } else {
    if (env.DB) {
      await recordPaymentEventNotificationFailure(env.DB, {
        status: "skipped",
        target: event.source?.userId,
        error: buildPaymentEventSkippedReason(env, event),
        imageMessageId: event.message.id
      });
    }
    console.warn("payment_event.skipped", {
      hasDb: Boolean(env.DB),
      hasUserId: Boolean(event.source?.userId),
      hasMessageId: Boolean(event.message.id)
    });
  }

  // 1:1 圖片 → 進收件佇列後通知管家人工處理；不再走舊推送橋。
  const userId = event.source?.userId;
  const messageId = event.message.id;
  if (env.DB && userId && messageId) {
    await enqueueAndProcess(
      env,
      {
        id: messageId,
        target: userId,
        sourceType: "user",
        messageType: "image",
        payload: JSON.stringify({
          content_provider:
            event.message.type === "image" && "contentProvider" in event.message
              ? event.message.contentProvider?.type ?? "unknown"
              : "unknown"
        }),
        receivedAt: lineEventTimestampIso(event.timestamp)
      },
      ctx
    );
  }

  return {
    handled: true,
    kind: "image"
  };
}

async function notifyManager(env: Env, paymentEventId: string): Promise<void> {
  if (!env.DB) {
    return;
  }

  if (!env.MANAGER_NOTIFY_TARGET || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    const error = !env.MANAGER_NOTIFY_TARGET
      ? "MANAGER_NOTIFY_TARGET_not_configured"
      : "LINE_CHANNEL_ACCESS_TOKEN_not_configured";
    await recordPaymentEventNotificationFailure(env.DB, {
      status: "skipped",
      target: env.MANAGER_NOTIFY_TARGET,
      error,
      paymentEventId
    });
    return;
  }

  try {
    const messageText = "收到新的匯款截圖，請至後台依奧丁丁訂單編號確認";
    const result = await sendReliableNotificationPush(env.DB, env, {
      orderNo: `payment_event:${paymentEventId}`,
      kind: "payment_event",
      target: env.MANAGER_NOTIFY_TARGET,
      messages: [textMessage(messageText)],
      payloadPreview: messageText
    });
    if (result.status !== "sent") {
      await recordPaymentEventNotificationFailure(env.DB, {
        status: result.status === "skipped" ? "skipped" : "failed",
        target: env.MANAGER_NOTIFY_TARGET,
        error: result.error ?? "payment_event_manager_notify_failed",
        paymentEventId
      });
      console.error("payment_event.manager_notify.failed", {
        error: result.error
      });
    }
  } catch (error) {
    await recordPaymentEventNotificationFailure(env.DB, {
      status: "failed",
      target: env.MANAGER_NOTIFY_TARGET,
      error: `payment_event_manager_notify_exception:${normalizePaymentNotificationError(error)}`,
      paymentEventId
    });
    console.error("payment_event.manager_notify.failed", {
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
}

async function recordPaymentEventNotificationFailure(
  db: D1Database,
  args: {
    error: string;
    status: NotificationDeliveryStatus;
    target?: string | null;
    paymentEventId?: string;
    imageMessageId?: string;
  }
): Promise<void> {
  const payloadPreview = [
    args.status === "skipped" ? "payment event manager notification skipped" : "payment event manager notification failed",
    args.paymentEventId ? `paymentEventId=${args.paymentEventId}` : null,
    args.imageMessageId ? `imageMessageId=${args.imageMessageId}` : null
  ]
    .filter(Boolean)
    .join("; ");

  if (args.status === "skipped") {
    await recordNotificationNotConfigured(db, {
      kind: "payment_event",
      error: args.error,
      target: args.target ?? undefined,
      scopeId: args.paymentEventId ?? args.imageMessageId,
      payloadPreview
    });
    return;
  }

  const sentAt = new Date().toISOString();
  const updatedAt = new Date().toISOString();
  await db
    .prepare(
      `INSERT OR IGNORE INTO notification_log (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
       VALUES (?, ?, 'payment_event', ?, ?, ?, ?, 'failed', ?)`
    )
    .bind(
      crypto.randomUUID(),
      `payment_event_failure:${args.paymentEventId ?? args.imageMessageId ?? crypto.randomUUID()}`,
      args.target?.trim() || "payment_event_unknown_target",
      sentAt,
      updatedAt,
      payloadPreview,
      args.error
    )
    .run();
}

function buildPaymentEventSkippedReason(env: Env, event: LineMessageEvent): string {
  const missing: string[] = [];
  if (!env.DB) missing.push("DB");
  if (!event.source?.userId) missing.push("line_user_id");
  if (!event.message.id) missing.push("image_message_id");
  return `payment_event_skipped_missing_${missing.join("_") || "unknown"}`;
}

function normalizePaymentNotificationError(error: unknown): string {
  if (!(error instanceof Error)) {
    return "unknown_error";
  }
  return error.message.length > 200 ? `${error.message.slice(0, 200)}...` : error.message;
}

