import type { Env } from "../config";

export interface TextMessage {
  type: "text";
  text: string;
}

export type LineOutboundMessage = TextMessage;

const lineApiBase = "https://api.line.me/v2/bot/message";
const lineDataApiBase = "https://api-data.line.me/v2/bot/message";
const lineProfileApiBase = "https://api.line.me/v2/bot/profile";
const globalLinePauseSettingKey = "there_auto_reply_paused";
const globalLinePauseError = "global_line_pause";
type GlobalLinePauseReason =
  | "global_line_pause"
  | "global_line_pause_db_missing"
  | "global_line_pause_setting_missing"
  | "global_line_pause_check_failed";
interface GlobalLinePauseState {
  paused: boolean;
  reason: GlobalLinePauseReason | null;
}
const retryKeysByMessages = new WeakMap<LineOutboundMessage[], Map<string, string>>();

function getAccessToken(env: Env): string {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) {
    throw new Error("LINE_CHANNEL_ACCESS_TOKEN is not configured");
  }

  return env.LINE_CHANNEL_ACCESS_TOKEN;
}

async function callLineApi(
  env: Env,
  path: string,
  payload: unknown,
  options: { retryKey?: string; target?: string; signal?: AbortSignal } = {}
): Promise<Response> {
  const pauseState = await getGlobalLinePauseState(env);
  if (pauseState.paused) {
    const error = pauseState.reason ?? globalLinePauseError;
    await recordGlobalLinePauseSkip(env, path, payload, options.target, error);
    return new Response(JSON.stringify({ ok: false, error }), {
      status: 423,
      headers: { "Content-Type": "application/json" }
    });
  }

  // LINE_RELAY_TOKEN also protects this Worker's inbound relay endpoint. Its
  // presence alone must not opt every outbound call into relay-client mode.
  // Routing is enabled only by an explicit relay URL.
  if (env.LINE_RELAY_URL) {
    if (!env.LINE_RELAY_TOKEN) {
      throw new Error("LINE relay is partially configured");
    }
    return fetch(env.LINE_RELAY_URL, {
      method: "POST",
      signal: options.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Line-Relay-Token": env.LINE_RELAY_TOKEN
      },
      body: JSON.stringify({
        path,
        payload,
        retryKey: options.retryKey
      })
    });
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${getAccessToken(env)}`,
    "Content-Type": "application/json"
  };
  if (options.retryKey) {
    headers["X-Line-Retry-Key"] = options.retryKey;
  }

  return fetch(`${lineApiBase}${path}`, {
    method: "POST",
    signal: options.signal,
    headers,
    body: JSON.stringify(payload)
  });
}

export async function reply(env: Env, replyToken: string, messages: LineOutboundMessage[]): Promise<Response> {
  return callLineApi(env, "/reply", {
    replyToken,
    messages
  });
}

export async function push(env: Env, to: string, messages: LineOutboundMessage[], options: { retryKey?: string; signal?: AbortSignal } = {}): Promise<Response> {
  const retryKey = options.retryKey ?? retryKeyForPush(to, messages);
  return callLineApi(env, "/push", {
    to,
    messages
  }, {
    retryKey,
    signal: options.signal,
    target: to
  });
}

export async function profile(env: Env, userId: string): Promise<Response> {
  if (env.LINE_RELAY_URL) {
    if (!env.LINE_RELAY_TOKEN) {
      throw new Error("LINE relay is partially configured");
    }
    return fetch(env.LINE_RELAY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Line-Relay-Token": env.LINE_RELAY_TOKEN
      },
      body: JSON.stringify({ path: "/profile", payload: { userId } })
    });
  }
  return fetch(`${lineProfileApiBase}/${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${getAccessToken(env)}` }
  });
}

export function textMessage(text: string): TextMessage {
  return {
    type: "text",
    text
  };
}

async function getGlobalLinePauseState(env: Env): Promise<GlobalLinePauseState> {
  if (!env.DB) {
    console.warn("line.global_pause_check.blocked", {
      reason: "database_not_configured"
    });
    return { paused: true, reason: "global_line_pause_db_missing" };
  }
  try {
    const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?")
      .bind(globalLinePauseSettingKey)
      .first<{ value: string }>();
    if (!row) {
      return { paused: true, reason: "global_line_pause_setting_missing" };
    }
    return row.value === "1"
      ? { paused: true, reason: "global_line_pause" }
      : { paused: false, reason: null };
  } catch (error) {
    console.warn("line.global_pause_check.blocked", {
      message: error instanceof Error ? error.message : "unknown error"
    });
    return { paused: true, reason: "global_line_pause_check_failed" };
  }
}

async function recordGlobalLinePauseSkip(
  env: Env,
  path: string,
  payload: unknown,
  target: string | undefined,
  errorReason: GlobalLinePauseReason
): Promise<void> {
  if (!env.DB) {
    console.warn("line.global_pause_log.unavailable", {
      reason: errorReason,
      target: target ?? path
    });
    return;
  }
  try {
    const now = new Date().toISOString();
    const payloadPreview = JSON.stringify(payload).slice(0, 500);
    // 全域停令刻意擋下最後一哩所有 LINE 對外訊息；停令期間管家通知也會被擋，這是用途不是缺陷。
    await env.DB.prepare(
      `INSERT INTO notification_log (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        crypto.randomUUID(),
        `skipped:global_line_pause:${path}:${now}:${crypto.randomUUID()}`,
        "manager_manual",
        target ?? path,
        now,
        now,
        payloadPreview,
        "skipped",
        errorReason
      )
      .run();
  } catch (error) {
    console.warn("line.global_pause_log.skipped", {
      message: error instanceof Error ? error.message : "unknown error"
    });
  }
}

function retryKeyForPush(to: string, messages: LineOutboundMessage[]): string {
  let byTarget = retryKeysByMessages.get(messages);
  if (!byTarget) {
    byTarget = new Map<string, string>();
    retryKeysByMessages.set(messages, byTarget);
  }
  const existing = byTarget.get(to);
  if (existing) {
    return existing;
  }
  const retryKey = crypto.randomUUID();
  byTarget.set(to, retryKey);
  return retryKey;
}

export interface DownloadedMessageContent {
  content: ArrayBuffer;
  contentType: string;
}

// 下載 LINE 訊息內容及 MIME（api-data 網域，同 Bearer token）。
export async function downloadMessageContentWithMetadata(env: Env, messageId: string): Promise<DownloadedMessageContent> {
  const resp = await fetch(`${lineDataApiBase}/${messageId}/content`, {
    headers: {
      Authorization: `Bearer ${getAccessToken(env)}`
    }
  });
  if (!resp.ok) {
    throw new Error(`line_content_${resp.status}`);
  }
  return {
    content: await resp.arrayBuffer(),
    contentType: resp.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream"
  };
}

export async function downloadMessageContent(env: Env, messageId: string): Promise<ArrayBuffer> {
  return (await downloadMessageContentWithMetadata(env, messageId)).content;
}

// ArrayBuffer → base64（分塊避免 String.fromCharCode 參數過多爆棧）。
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
