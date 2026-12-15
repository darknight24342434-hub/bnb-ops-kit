import {
  classifyCleaningReportText,
  cleaningReportTypeLabel,
  createCleaningReport,
  lineEventTimestampIso
} from "../cleaningReports";
import type { Env } from "../config";
import { reply, textMessage } from "../line/client";
import type { LineMessageEvent } from "../line/router";
import type { HandlerResult } from "./message";

export async function handleCleaningGroupText(event: LineMessageEvent, env: Env): Promise<HandlerResult> {
  const groupId = event.source?.groupId;
  const text = event.message.type === "text" && "text" in event.message ? event.message.text : "";
  const reportType = classifyCleaningReportText(text);

  if (!groupId || !reportType) {
    return {
      handled: true,
      kind: "cleaning_group_text_ignored"
    };
  }

  if (!env.DB) {
    console.warn("cleaning_report.skipped", {
      reason: "database_not_configured",
      groupId,
      reportType
    });
    return {
      handled: true,
      kind: "cleaning_report_skipped"
    };
  }

  await createCleaningReport(env.DB, {
    groupId,
    lineUserId: event.source?.userId ?? null,
    reportType,
    text,
    reportedAt: lineEventTimestampIso(event.timestamp)
  });

  if (event.replyToken && env.LINE_CHANNEL_ACCESS_TOKEN) {
    try {
      await reply(env, event.replyToken, [textMessage(`已記錄：${cleaningReportTypeLabel(reportType)}`)]);
    } catch (error) {
      console.error("cleaning_report.reply.failed", {
        groupId,
        reportType,
        message: error instanceof Error ? error.message : "unknown error"
      });
    }
  }

  return {
    handled: true,
    kind: `cleaning_${reportType}`
  };
}

export async function handleCleaningGroupImage(event: LineMessageEvent, env: Env): Promise<HandlerResult> {
  const groupId = event.source?.groupId;
  const messageId = event.message.id;

  if (!groupId || !messageId) {
    return {
      handled: true,
      kind: "cleaning_photo_ignored"
    };
  }

  if (!env.DB) {
    console.warn("cleaning_report.skipped", {
      reason: "database_not_configured",
      groupId,
      reportType: "photo"
    });
    return {
      handled: true,
      kind: "cleaning_report_skipped"
    };
  }

  await createCleaningReport(env.DB, {
    groupId,
    lineUserId: event.source?.userId ?? null,
    reportType: "photo",
    lineMessageId: messageId,
    reportedAt: lineEventTimestampIso(event.timestamp)
  });

  return {
    handled: true,
    kind: "cleaning_photo"
  };
}
