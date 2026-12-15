import type { Env } from "../config";
import { tryAutoDispatchCheckoutFromUserText } from "../autoDispatch";
import { handleCleaningGroupImage, handleCleaningGroupText } from "../handlers/cleaning";
import { handleImageMessage } from "../handlers/image";
import { handlePostback, handleStickerMessage, handleTextMessage, type HandlerResult } from "../handlers/message";
import { lineEventTimestampIso, recordLineGroupJoin, recordLineGroupLeave, recordLineGroupSeen } from "../cleaningReports";
import { tryCreateDraftInquiryFromUserText } from "../draftInquiries";
import { isExcludedFromGuestTreatment } from "../internalIdentities";
import { tryBindOrderNoFromUserText } from "../notifications";
import { tryHandleWatchdogCommand } from "../watchdog";

export interface LineSource {
  type: "user" | "group" | "room";
  userId?: string;
  groupId?: string;
  roomId?: string;
}

export interface LineMentionee {
  index?: number;
  length?: number;
  userId?: string;
  type?: string;
  isSelf?: boolean;
}

export interface LineTextMessage {
  type: "text";
  id: string;
  text: string;
  mention?: {
    mentionees?: LineMentionee[];
  };
}

export interface LineImageMessage {
  type: "image";
  id: string;
  contentProvider?: {
    type: string;
  };
}

export interface LineStickerMessage {
  type: "sticker";
  id: string;
  packageId?: string;
  stickerId?: string;
  stickerResourceType?: string;
  keywords?: string[];
  text?: string;
}

export interface LinePostback {
  data: string;
  params?: Record<string, string>;
}

export interface LineEvent {
  webhookEventId?: string;
  type: string;
  replyToken?: string;
  source?: LineSource;
  timestamp?: number;
  message?: LineTextMessage | LineImageMessage | LineStickerMessage | { type: string; id?: string };
  postback?: LinePostback;
}

export interface LineMessageEvent extends LineEvent {
  type: "message";
  message: LineTextMessage | LineImageMessage | LineStickerMessage | { type: string; id?: string };
}

export interface LineWebhookBody {
  destination?: string;
  events?: LineEvent[];
}

export interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface LineHandlerSet {
  onText: (event: LineMessageEvent, env: Env, ctx?: WaitUntilContext) => Promise<HandlerResult>;
  onImage: (event: LineMessageEvent, env: Env, ctx?: WaitUntilContext) => Promise<HandlerResult>;
  onSticker?: (event: LineMessageEvent, env: Env, ctx?: WaitUntilContext) => Promise<HandlerResult>;
  onPostback: (event: LineEvent, env: Env) => Promise<HandlerResult>;
  onGroupText?: (event: LineMessageEvent, env: Env) => Promise<HandlerResult>;
  onGroupImage?: (event: LineMessageEvent, env: Env) => Promise<HandlerResult>;
}

export interface RouterResult {
  received: number;
  handled: string[];
  ignored: string[];
}

const defaultHandlers: LineHandlerSet = {
  onText: handleTextMessage,
  onImage: handleImageMessage,
  onSticker: handleStickerMessage,
  onPostback: handlePostback,
  onGroupText: handleCleaningGroupText,
  onGroupImage: handleCleaningGroupImage
};

export async function routeLineWebhook(
  body: LineWebhookBody,
  env: Env,
  handlers: LineHandlerSet = defaultHandlers,
  ctx?: WaitUntilContext
): Promise<RouterResult> {
  const events = body.events ?? [];
  const handled: string[] = [];
  const ignored: string[] = [];

  for (const event of events) {
    const groupId = event.source?.type === "group" ? event.source.groupId : undefined;
    if (groupId && env.DB) {
      await recordGroupActivity(event, env.DB, groupId);
    }

    if (groupId && event.type === "join") {
      handled.push("group_join");
      continue;
    }

    if (groupId && event.type === "leave") {
      handled.push("group_leave");
      continue;
    }

    if (isMessageEvent(event) && event.message.type === "text") {
      if (!groupId) {
        const watchdogResult = await tryHandleWatchdogCommand(event, env);
        if (watchdogResult) {
          handled.push(watchdogResult.kind);
          continue;
        }

        // 排除規則要放在「被排除的那件事」旁邊，不要放在「所有事情」前面。
        // Internal users are excluded only from guest treatment: guest inquiries, auto replies, and guest ticketing.
        if (event.source?.type === "user" && env.DB && (await isExcludedFromGuestTreatment(env.DB, event.source.userId))) {
          handled.push("internal_identity_ignored");
          continue;
        }

        const bookingBindResult = await tryBindOrderNoFromUserText(event, env);
        if (bookingBindResult) {
          handled.push(bookingBindResult.kind);
          continue;
        }

        const checkoutDispatchResult = await tryAutoDispatchCheckoutFromUserText(event, env);
        if (checkoutDispatchResult) {
          handled.push(checkoutDispatchResult.kind);
          continue;
        }

        const draftInquiryResult = await tryCreateDraftInquiryFromUserText(event, env);
        if (draftInquiryResult) {
          handled.push(draftInquiryResult.kind);
        }
      }

      // 訂房草稿只負責留單並通知管家，不能吃掉客人的客服回覆。
      // 1:1 訊息仍繼續交給一般客服／AI小幫手（local-node Hermes；舊引擎（admin-node）已退役（2026-08-04 管理者令））；群組只保留既有房務分流。
      const result =
        groupId && handlers.onGroupText
          ? await handlers.onGroupText(event, env)
          : await handlers.onText(event, env, ctx);
      handled.push(result.kind);
      continue;
    }

    if (isMessageEvent(event) && event.message.type === "image") {
      // 群組圖片只走既有房務處理；1:1 圖片才交一般客服／AI小幫手（local-node Hermes；舊引擎（admin-node）已退役（2026-08-04 管理者令））。
      const result =
        groupId && handlers.onGroupImage
          ? await handlers.onGroupImage(event, env)
          : await handlers.onImage(event, env, ctx);
      handled.push(result.kind);
      continue;
    }

    if (isMessageEvent(event) && event.message.type === "sticker") {
      if (groupId) {
        ignored.push("message:sticker");
        continue;
      }
      const result = handlers.onSticker
        ? await handlers.onSticker(event, env, ctx)
        : await handleStickerMessage(event, env, ctx);
      handled.push(result.kind);
      continue;
    }

    if (event.type === "postback") {
      const result = await handlers.onPostback(event, env);
      handled.push(result.kind);
      continue;
    }

    ignored.push(`${event.type}:${event.message?.type ?? "none"}`);
  }

  return {
    received: events.length,
    handled,
    ignored
  };
}

async function recordGroupActivity(event: LineEvent, db: D1Database, groupId: string): Promise<void> {
  const happenedAt = lineEventTimestampIso(event.timestamp);

  if (event.type === "join") {
    await recordLineGroupJoin(db, groupId, happenedAt);
    return;
  }

  if (event.type === "leave") {
    await recordLineGroupLeave(db, groupId, happenedAt);
    return;
  }

  if (event.type === "message") {
    await recordLineGroupSeen(db, groupId, happenedAt);
  }
}

function isMessageEvent(event: LineEvent): event is LineMessageEvent {
  return event.type === "message" && Boolean(event.message);
}

