import type { Env } from "../config";
import { lineEventTimestampIso } from "../cleaningReports";
import type { LineEvent, LineMessageEvent, LineStickerMessage, WaitUntilContext } from "../line/router";
import { enqueueAndProcess } from "../thereInbox";
import { tryHandleWatchdogCommand } from "../watchdog";

export interface HandlerResult {
  handled: true;
  kind: string;
}

export async function handleTextMessage(
  event: LineMessageEvent,
  env?: Env,
  ctx?: WaitUntilContext
): Promise<HandlerResult> {
  const text = event.message.type === "text" && "text" in event.message ? event.message.text : "";
  if (env) {
    const watchdogResult = await tryHandleWatchdogCommand(event, env);
    if (watchdogResult) {
      return watchdogResult;
    }
  }

  console.log("line.text.received", {
    replyToken: Boolean(event.replyToken),
    sourceType: event.source?.type,
    text
  });

  // R12 v7：1:1 未命中文字（層層攔截後放行到這裡）→ 進收件佇列（斷線不漏、自動重試）。
  // 未配置橋接（無 DB）時 enqueueAndProcess 靜默跳過，維持原行為。
  const userId = event.source?.type === "user" ? event.source.userId : undefined;
  const messageId = event.message.id;
  if (env && userId && text.trim() && messageId) {
    await enqueueAndProcess(
      env,
      {
        id: messageId,
        target: userId,
        sourceType: "user",
        messageType: "text",
        payload: text.trim(),
        receivedAt: lineEventTimestampIso(event.timestamp)
      },
      ctx
    );
  }

  return {
    handled: true,
    kind: "text"
  };
}

export async function handlePostback(event: LineEvent): Promise<HandlerResult> {
  console.log("line.postback.received", {
    sourceType: event.source?.type,
    data: event.postback?.data
  });

  return {
    handled: true,
    kind: "postback"
  };
}

export async function handleStickerMessage(
  event: LineMessageEvent,
  env: Env,
  ctx?: WaitUntilContext
): Promise<HandlerResult> {
  const message = event.message as LineStickerMessage;
  const userId = event.source?.type === "user" ? event.source.userId : undefined;
  if (env.DB && userId && message.id) {
    const payload = JSON.stringify({
      package_id: message.packageId ?? null,
      sticker_id: message.stickerId ?? null,
      resource_type: message.stickerResourceType ?? null,
      keywords: Array.isArray(message.keywords) ? message.keywords.slice(0, 30) : [],
      text: typeof message.text === "string" ? message.text : null
    });
    await enqueueAndProcess(
      env,
      {
        id: message.id,
        target: userId,
        sourceType: "user",
        messageType: "sticker",
        payload,
        receivedAt: lineEventTimestampIso(event.timestamp)
      },
      ctx
    );
  }
  return { handled: true, kind: "sticker" };
}

