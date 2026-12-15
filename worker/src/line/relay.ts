import type { Env } from "../config";

const lineApiBase = "https://api.line.me/v2/bot/message";
const lineBotInfoUrl = "https://api.line.me/v2/bot/info";
const lineProfileApiBase = "https://api.line.me/v2/bot/profile";
const maximumRequestBytes = 32 * 1024;

interface RelayBody {
  path?: unknown;
  payload?: unknown;
  retryKey?: unknown;
}

export async function handleLineRelay(request: Request, env: Env): Promise<Response> {
  if (!env.LINE_RELAY_TOKEN || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return json({ ok: false, error: "relay_not_configured" }, 503);
  }

  const presented = request.headers.get("x-line-relay-token") ?? "";
  if (!(await equalSecret(presented, env.LINE_RELAY_TOKEN))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const declaredLength = Number(request.headers.get("content-length") || "0");
  if (declaredLength > maximumRequestBytes) {
    return json({ ok: false, error: "payload_too_large" }, 413);
  }

  let body: RelayBody;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > maximumRequestBytes) {
      return json({ ok: false, error: "payload_too_large" }, 413);
    }
    body = JSON.parse(raw) as RelayBody;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }

  if (body.path !== "/push" && body.path !== "/reply" && body.path !== "/info" && body.path !== "/profile") {
    return json({ ok: false, error: "invalid_path" }, 400);
  }
  if (body.path === "/info") {
    const upstream = await fetch(lineBotInfoUrl, {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` }
    });
    return relayResponse(upstream);
  }
  if (body.path === "/profile") {
    const userId = readProfileUserId(body.payload);
    if (!userId) return json({ ok: false, error: "invalid_payload" }, 400);
    const upstream = await fetch(`${lineProfileApiBase}/${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` }
    });
    return relayResponse(upstream);
  }
  if (!validPayload(body.path, body.payload)) {
    return json({ ok: false, error: "invalid_payload" }, 400);
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    "Content-Type": "application/json"
  };
  if (typeof body.retryKey === "string" && /^[0-9a-f-]{36}$/i.test(body.retryKey)) {
    headers["X-Line-Retry-Key"] = body.retryKey;
  }

  const upstream = await fetch(`${lineApiBase}${body.path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body.payload)
  });
  return relayResponse(upstream);
}

async function relayResponse(upstream: Response): Promise<Response> {
  const headers = new Headers({
    "Content-Type": upstream.headers.get("content-type") || "application/json",
    "Cache-Control": "no-store"
  });
  // Required to distinguish a previously accepted retry from a real conflict.
  for (const name of ["x-line-request-id", "x-line-accepted-request-id", "retry-after"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(await upstream.arrayBuffer(), {
    status: upstream.status,
    headers
  });
}

function validPayload(path: "/push" | "/reply", payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  if (path === "/push" && !validLineIdentifier(record.to)) return false;
  if (path === "/reply" && !validReplyToken(record.replyToken)) return false;
  if (!Array.isArray(record.messages) || record.messages.length < 1 || record.messages.length > 5) {
    return false;
  }
  return record.messages.every((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    const item = message as Record<string, unknown>;
    return item.type === "text" && typeof item.text === "string" && item.text.length > 0 && item.text.length <= 5000;
  });
}

function validLineIdentifier(value: unknown): boolean {
  return typeof value === "string" && /^[UCR][0-9a-f]{32}$/i.test(value);
}

function validReplyToken(value: unknown): boolean {
  return typeof value === "string" && value.length >= 20 && value.length <= 200;
}

function readProfileUserId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const userId = (payload as Record<string, unknown>).userId;
  return validLineIdentifier(userId) && String(userId).startsWith("U") ? String(userId) : null;
}

async function equalSecret(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right))
  ]);
  const a = new Uint8Array(leftHash);
  const b = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index];
  return difference === 0;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}
