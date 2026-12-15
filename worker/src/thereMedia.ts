import type { Env } from "./config";
import { downloadMessageContentWithMetadata } from "./line/client";

const MEDIA_CHUNK_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface StoredMediaManifest {
  kind: "image";
  mime_type: string;
  byte_length: number;
  sha256: string;
  chunk_count: number;
  download_path: string;
}

interface MediaRow {
  message_id: string;
  media_kind: string;
  mime_type: string | null;
  byte_length: number;
  sha256: string | null;
  chunk_count: number;
  status: string;
}

export async function ensureLineImageStored(env: Env, messageId: string): Promise<StoredMediaManifest> {
  if (!env.DB) throw new Error("database_not_configured");
  const existing = await getStoredMediaManifest(env.DB, messageId);
  if (existing) return existing;

  try {
    const downloaded = await downloadMessageContentWithMetadata(env, messageId);
    if (!downloaded.contentType.toLowerCase().startsWith("image/")) {
      throw new Error(`line_content_not_image:${downloaded.contentType}`);
    }
    if (downloaded.content.byteLength <= 0 || downloaded.content.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`line_content_size_invalid:${downloaded.content.byteLength}`);
    }
    await storeImageContent(env.DB, messageId, downloaded.content, downloaded.contentType);
    const stored = await getStoredMediaManifest(env.DB, messageId);
    if (!stored) throw new Error("media_store_verify_failed");
    return stored;
  } catch (error) {
    await recordMediaFailure(env.DB, messageId, error);
    throw error;
  }
}

export async function storeImageContent(
  db: D1Database,
  messageId: string,
  content: ArrayBuffer,
  mimeType: string
): Promise<void> {
  const bytes = new Uint8Array(content);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += MEDIA_CHUNK_BYTES) {
    chunks.push(bytesToBase64(bytes.subarray(offset, offset + MEDIA_CHUNK_BYTES)));
  }
  const digest = await crypto.subtle.digest("SHA-256", content);
  const sha256 = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
  const now = new Date().toISOString();
  const statements = [
    db.prepare("DELETE FROM there_media_chunks WHERE message_id=?").bind(messageId),
    db
      .prepare(
        `INSERT INTO there_media
         (message_id, media_kind, mime_type, byte_length, sha256, chunk_count, metadata_json, status, last_error, stored_at, updated_at)
         VALUES (?, 'image', ?, ?, ?, ?, NULL, 'ready', NULL, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           media_kind=excluded.media_kind, mime_type=excluded.mime_type,
           byte_length=excluded.byte_length, sha256=excluded.sha256,
           chunk_count=excluded.chunk_count, status='ready', last_error=NULL,
           stored_at=excluded.stored_at, updated_at=excluded.updated_at`
      )
      .bind(messageId, mimeType, bytes.length, sha256, chunks.length, now, now),
    ...chunks.map((chunk, index) =>
      db
        .prepare("INSERT INTO there_media_chunks (message_id, chunk_index, base64_data) VALUES (?, ?, ?)")
        .bind(messageId, index, chunk)
    )
  ];
  await db.batch(statements);
}

export async function getStoredMediaManifest(
  db: D1Database,
  messageId: string
): Promise<StoredMediaManifest | null> {
  const row = await db
    .prepare(
      `SELECT message_id, media_kind, mime_type, byte_length, sha256, chunk_count, status
       FROM there_media WHERE message_id=? AND status='ready'`
    )
    .bind(messageId)
    .first<MediaRow>();
  if (!row || row.media_kind !== "image" || !row.mime_type || !row.sha256 || row.chunk_count <= 0) return null;
  return {
    kind: "image",
    mime_type: row.mime_type,
    byte_length: Number(row.byte_length),
    sha256: row.sha256,
    chunk_count: Number(row.chunk_count),
    download_path: `/there/bridge/media/${encodeURIComponent(messageId)}`
  };
}

export async function getStoredMediaChunk(db: D1Database, messageId: string, chunkIndex: number): Promise<Uint8Array | null> {
  const row = await db
    .prepare("SELECT base64_data FROM there_media_chunks WHERE message_id=? AND chunk_index=?")
    .bind(messageId, chunkIndex)
    .first<{ base64_data: string }>();
  return row ? base64ToBytes(row.base64_data) : null;
}

async function recordMediaFailure(db: D1Database, messageId: string, error: unknown): Promise<void> {
  const now = new Date().toISOString();
  const reason = (error instanceof Error ? error.message : "unknown_error").slice(0, 300);
  try {
    await db
      .prepare(
        `INSERT INTO there_media
         (message_id, media_kind, mime_type, byte_length, sha256, chunk_count, metadata_json, status, last_error, stored_at, updated_at)
         VALUES (?, 'image', NULL, 0, NULL, 0, NULL, 'failed', ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET status='failed', last_error=excluded.last_error, updated_at=excluded.updated_at`
      )
      .bind(messageId, reason, now, now)
      .run();
  } catch (recordError) {
    console.error("there.media.failure_record_failed", {
      id: messageId,
      message: recordError instanceof Error ? recordError.message : "unknown_error"
    });
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
