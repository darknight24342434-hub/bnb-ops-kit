import type { ReplyReviewItem } from "./replyAuthority";

export const SENT_SHARE_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

export interface SentShareItem extends ReplyReviewItem {
  display_name?: string | null;
}

export async function createSentShareToken(secret: string, expiresAtEpoch: number): Promise<string> {
  const expiresAt = normalizeEpoch(expiresAtEpoch);
  const signature = await signSentSharePayload(secret, expiresAt);
  return `${expiresAt}.${signature}`;
}

export async function verifySentShareToken(
  token: string,
  secret: string | undefined,
  nowEpoch = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!secret) {
    return false;
  }

  const match = /^(\d{1,16})\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!match) {
    return false;
  }

  const expiresAt = Number(match[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(nowEpoch)) {
    return false;
  }

  let signature: Uint8Array;
  try {
    signature = decodeBase64Url(match[2]);
  } catch {
    return false;
  }
  if (signature.byteLength !== 32) {
    return false;
  }

  const key = await importHmacKey(secret, ["verify"]);
  return crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    new TextEncoder().encode(`sent|${expiresAt}`)
  );
}

export function sentShareExpiredHtml(): string {
  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>連結已失效</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f7f5;color:#173126;font-family:"Noto Sans TC","Microsoft JhengHei",sans-serif}main{min-height:100vh;display:grid;place-items:center;padding:24px}.card{width:min(100%,520px);background:#fff;border:1px solid #d8e5dd;border-radius:18px;padding:28px;box-shadow:0 12px 36px rgba(23,49,38,.08)}h1{margin:0 0 12px;font-size:26px}p{margin:0;color:#52665c;line-height:1.7}
</style></head><body><main><section class="card"><h1>連結已失效</h1><p>這份已發送清冊的分享連結已過期或無效，請向提供連結的人索取新的連結。</p></section></main></body></html>`;
}

export function sentShareHtml(items: SentShareItem[]): string {
  const rows = items.map(renderSentItem).join("");
  const content = rows || '<section class="empty">目前沒有已發送訊息。</section>';
  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>已發送清冊</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f7f5;color:#173126;font-family:"Noto Sans TC","Microsoft JhengHei",sans-serif}main{width:min(100%,780px);margin:0 auto;padding:14px 12px 48px}header{padding:10px 2px 6px}h1{font-size:25px;margin:0}.sub{color:#64766d;font-size:13px;margin-top:5px}.notice{margin:12px 0 16px;padding:14px 15px;background:#fff8dc;border:1px solid #ead48b;border-radius:13px;color:#5e4b10;font-weight:700;line-height:1.65}.item,.empty{background:#fff;border:1px solid #d8e5dd;border-radius:15px;padding:16px;margin:12px 0;box-shadow:0 6px 20px rgba(23,49,38,.04)}.name{font-size:19px;font-weight:800}.meta{margin-top:5px;color:#65766d;font-size:13px}.label{display:block;margin-top:15px;color:#65766d;font-size:12px;font-weight:700}.message{margin-top:6px;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7}.delivery{display:inline-block;margin-top:7px;padding:5px 9px;border-radius:999px;background:#e7f7ed;color:#146c36;font-size:13px;font-weight:800}@media(min-width:700px){main{padding-top:28px}.item{padding:20px}}
</style></head><body><main><header><h1>已發送清冊</h1><div class="sub">僅供查看，內容不可在此頁變更</div></header><aside class="notice">若您先前已親自回覆過同一位客人，客人可能收到重複訊息，建議親自致意</aside>${content}</main></body></html>`;
}

function renderSentItem(item: SentShareItem): string {
  const displayName = item.display_name?.trim() || "客人";
  const message = item.final_text ?? item.draft_text;
  const sentAt = item.sent_at || "時間未記錄";
  const delivery = item.line_status !== null ? `已送達（狀態碼 ${item.line_status}）` : "送達狀態未記錄";
  return `<article class="item"><div class="name">${escapeHtml(displayName)}</div><div class="meta">發出時間：${escapeHtml(sentAt)}</div><span class="label">發出內容全文</span><div class="message">${escapeHtml(message)}</div><span class="label">送達狀態</span><div class="delivery">${escapeHtml(delivery)}</div></article>`;
}

function normalizeEpoch(value: number): number {
  const epoch = Math.floor(value);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) {
    throw new Error("invalid_sent_share_expiry");
  }
  return epoch;
}

async function signSentSharePayload(secret: string, expiresAtEpoch: number): Promise<string> {
  const key = await importHmacKey(secret, ["sign"]);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`sent|${expiresAtEpoch}`)
  );
  return encodeBase64Url(new Uint8Array(signature));
}

async function importHmacKey(secret: string, usages: Array<"sign" | "verify">): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages
  );
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => {
    const replacements: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    };
    return replacements[character];
  });
}
