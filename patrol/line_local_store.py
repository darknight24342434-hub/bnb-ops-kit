# -*- coding: utf-8 -*-
"""Durable local-first storage for LINE OA shadow scans.

The LINE browser scan writes every observed event here before any Cloudflare
import is attempted.  Media is downloaded to the local-node internal disk first and
then copied to the external archive when it is available.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable


DEFAULT_DB_PATH = Path(r"C:\ExampleBnB\data\line\line_local.sqlite3")
DEFAULT_MEDIA_DIR = Path(r"C:\ExampleBnB\data\line\media_spool")
DEFAULT_ARCHIVE_DIR = Path(r"D:\ExampleBnB_Backup\line_archive\media")
MAX_MEDIA_BYTES = 100 * 1024 * 1024
TAIPEI = timezone(timedelta(hours=8))


class LocalStoreError(RuntimeError):
    pass


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path), timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=FULL")
    con.execute("PRAGMA busy_timeout=30000")
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS line_messages (
          message_id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          nickname TEXT,
          message_timestamp INTEGER,
          message_time TEXT,
          direction TEXT NOT NULL,
          message_type TEXT,
          text_content TEXT,
          package_id TEXT,
          sticker_id TEXT,
          sticker_resource_type TEXT,
          sticker_keywords_json TEXT,
          sticker_text TEXT,
          event_type TEXT,
          source_user_id TEXT,
          send_id TEXT,
          biz_id TEXT,
          quote_token TEXT,
          file_name TEXT,
          file_size INTEGER,
          content_provider_type TEXT,
          original_content_url TEXT,
          preview_image_url TEXT,
          local_media_path TEXT,
          archive_media_path TEXT,
          media_mime_type TEXT,
          media_byte_length INTEGER,
          media_sha256 TEXT,
          media_status TEXT NOT NULL DEFAULT 'none',
          archive_status TEXT NOT NULL DEFAULT 'not_applicable',
          media_error TEXT,
          raw_json TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          cloud_synced_at TEXT,
          workflow_synced_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_line_messages_chat_time
          ON line_messages(chat_id, message_timestamp, message_id);
        CREATE INDEX IF NOT EXISTS idx_line_messages_media_status
          ON line_messages(media_status, message_timestamp);
        CREATE TABLE IF NOT EXISTS line_scan_runs (
          run_at TEXT PRIMARY KEY,
          completed_at TEXT NOT NULL,
          messages_seen INTEGER NOT NULL,
          messages_new INTEGER NOT NULL,
          media_ready INTEGER NOT NULL,
          media_failed INTEGER NOT NULL,
          archive_failed INTEGER NOT NULL,
          ok INTEGER NOT NULL,
          detail_json TEXT NOT NULL
        );
        """
    )
    columns = {row[1] for row in con.execute("PRAGMA table_info(line_messages)")}
    if "content_hash" not in columns:
        con.execute("ALTER TABLE line_messages ADD COLUMN content_hash TEXT")
    if "workflow_synced_at" not in columns:
        con.execute("ALTER TABLE line_messages ADD COLUMN workflow_synced_at TEXT")
        # Everything already delivered to the cloud workflow is part of the
        # cutover snapshot.  Only newer rows must enter the local-node workflow.
        con.execute(
            "UPDATE line_messages SET workflow_synced_at=cloud_synced_at "
            "WHERE workflow_synced_at IS NULL AND cloud_synced_at IS NOT NULL"
        )
    con.commit()
    return con


def _safe_id(value: object) -> str:
    raw = str(value or "").strip()
    if not raw:
        raise LocalStoreError("message_id_missing")
    if re.fullmatch(r"[A-Za-z0-9_.-]{1,180}", raw):
        return raw
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _media_source(message: dict) -> tuple[str | None, str | None]:
    original = str(message.get("original_content_url") or "").strip()
    if original:
        return original, None
    if str(message.get("msg_type") or "") == "sticker":
        sticker_id = str(message.get("sticker_id") or "").strip()
        if re.fullmatch(r"[0-9]{1,20}", sticker_id):
            return (
                "https://stickershop.line-scdn.net/stickershop/v1/sticker/"
                f"{sticker_id}/ANDROID/sticker.png",
                "image/png",
            )
    return None, None


LINE_BROWSER_MEDIA_TYPES = frozenset({"image", "video", "audio", "file"})


def browser_media_required(message: dict) -> bool:
    """Return whether LINE-hosted original bytes must arrive via the OA browser.

    LINE OA message events expose a contentHash for locally hosted media, but
    no public originalContentUrl.  The authenticated browser can resolve the
    hash for images, videos, audio and files.  Treat every such event as media
    work even when the hash/bytes are temporarily absent, so the scan is marked
    failed and the chat cursor is retried instead of silently storing `none`.
    """

    return (
        str(message.get("content_provider_type") or "").strip().lower() == "line"
        and str(message.get("msg_type") or "").strip().lower()
        in LINE_BROWSER_MEDIA_TYPES
    )


def _image_mime_from_magic(head: bytes) -> str | None:
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def _extension(mime_type: str, message_type: str) -> str:
    normalized = (mime_type or "").split(";", 1)[0].strip().lower()
    mapping = {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "image/heic": ".heic",
        "image/heif": ".heif",
        "video/mp4": ".mp4",
        "audio/m4a": ".m4a",
        "audio/mp4": ".m4a",
        "audio/mpeg": ".mp3",
        "application/pdf": ".pdf",
    }
    if normalized in mapping:
        return mapping[normalized]
    fallback = {
        "image": ".img",
        "video": ".video",
        "audio": ".audio",
        "file": ".bin",
        "sticker": ".png",
    }
    return fallback.get(message_type, ".bin")


def _download_media(
    url: str,
    final_base: Path,
    message_type: str,
    expected_mime: str | None,
    *,
    opener: Callable = urllib.request.urlopen,
    timeout: float = 20.0,
    attempts: int = 2,
) -> tuple[Path, str, int, str]:
    final_base.parent.mkdir(parents=True, exist_ok=True)
    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        temp_path: Path | None = None
        try:
            request = urllib.request.Request(
                url,
                headers={
                    "User-Agent": "Mozilla/5.0 ExampleBnB-local-node-LineArchive/1.0",
                    "Referer": "https://chat.line.biz/",
                    "Accept": "*/*",
                },
            )
            digest = hashlib.sha256()
            total = 0
            first = bytearray()
            with opener(request, timeout=timeout) as response:
                header_mime = str(response.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                mime_type = header_mime or str(expected_mime or "").lower()
                extension = _extension(mime_type, message_type)
                final_path = final_base.with_suffix(extension)
                temp_path = final_path.with_suffix(final_path.suffix + f".part.{os.getpid()}")
                with temp_path.open("wb") as handle:
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > MAX_MEDIA_BYTES:
                            raise LocalStoreError("media_too_large")
                        if len(first) < 32:
                            first.extend(chunk[: 32 - len(first)])
                        digest.update(chunk)
                        handle.write(chunk)
                    handle.flush()
                    os.fsync(handle.fileno())
            if total < 1:
                raise LocalStoreError("media_empty")
            detected = _image_mime_from_magic(bytes(first))
            if message_type in ("image", "sticker"):
                if detected:
                    mime_type = detected
                    corrected_path = final_base.with_suffix(_extension(mime_type, message_type))
                    if corrected_path != final_path:
                        corrected_temp = corrected_path.with_suffix(corrected_path.suffix + f".part.{os.getpid()}")
                        os.replace(temp_path, corrected_temp)
                        temp_path = corrected_temp
                        final_path = corrected_path
                elif not mime_type.startswith("image/"):
                    raise LocalStoreError(f"media_not_image:{mime_type or 'unknown'}")
            os.replace(temp_path, final_path)
            return final_path, mime_type or "application/octet-stream", total, digest.hexdigest()
        except Exception as exc:
            last_error = exc
            if temp_path is not None:
                temp_path.unlink(missing_ok=True)
            if attempt < attempts:
                time.sleep(float(attempt))
    raise LocalStoreError(f"media_download_failed:{type(last_error).__name__}:{last_error}") from last_error


def _write_embedded_media(
    encoded: str,
    final_base: Path,
    message_type: str,
    mime_type: str | None,
) -> tuple[Path, str, int, str]:
    try:
        content = base64.b64decode(encoded, validate=True)
    except Exception as exc:
        raise LocalStoreError(f"embedded_media_base64_invalid:{type(exc).__name__}") from exc
    if not content:
        raise LocalStoreError("embedded_media_empty")
    if len(content) > MAX_MEDIA_BYTES:
        raise LocalStoreError("embedded_media_too_large")
    detected = _image_mime_from_magic(content[:32])
    normalized_mime = str(mime_type or "").split(";", 1)[0].strip().lower()
    if message_type in ("image", "sticker"):
        if detected:
            normalized_mime = detected
        elif not normalized_mime.startswith("image/"):
            raise LocalStoreError(f"embedded_media_not_image:{normalized_mime or 'unknown'}")
    normalized_mime = normalized_mime or "application/octet-stream"
    final_path = final_base.with_suffix(_extension(normalized_mime, message_type))
    final_path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = final_path.with_suffix(final_path.suffix + f".part.{os.getpid()}")
    try:
        with temp_path.open("wb") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, final_path)
    finally:
        temp_path.unlink(missing_ok=True)
    return final_path, normalized_mime, len(content), hashlib.sha256(content).hexdigest()


def _archive_path(archive_root: Path, message: dict, source_path: Path) -> Path:
    raw_timestamp = message.get("timestamp")
    try:
        date = datetime.fromtimestamp(int(raw_timestamp) / 1000, TAIPEI)
    except Exception:
        date = datetime.now(TAIPEI)
    return archive_root / f"{date:%Y}" / f"{date:%m}" / f"{date:%d}" / source_path.name


def _copy_archive(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_file() and target.stat().st_size == source.stat().st_size:
        return
    temp = target.with_suffix(target.suffix + f".part.{os.getpid()}")
    try:
        shutil.copyfile(source, temp)
        with temp.open("r+b") as handle:
            os.fsync(handle.fileno())
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def inspect_media_file(path: Path, message_type: str, mime_type: str | None) -> tuple[str, int, str]:
    """Hash and validate without loading a large file into memory."""
    digest = hashlib.sha256()
    total = 0
    head = b""
    with path.open('rb') as handle:
        while chunk := handle.read(1024 * 1024):
            if not head:
                head = chunk[:32]
            total += len(chunk)
            if total > MAX_MEDIA_BYTES:
                raise LocalStoreError('media_size_limit')
            digest.update(chunk)
    if not total:
        raise LocalStoreError('media_empty')
    mime = str(mime_type or '').split(';', 1)[0].strip().lower()
    detected = _image_mime_from_magic(head)
    if detected:
        mime = detected
    elif len(head) >= 12 and head[4:8] == b'ftyp' and message_type in ('video', 'file'):
        mime = 'video/mp4'
    elif message_type in ('image', 'sticker') and not mime.startswith('image/'):
        raise LocalStoreError('media_content_invalid')
    if mime in ('text/html', 'application/xhtml+xml'):
        raise LocalStoreError('media_content_invalid')
    return mime or 'application/octet-stream', total, digest.hexdigest()


def media_error_category(error: str) -> str:
    """Stable operational categories; preserve the precise code separately."""
    if any(code in error for code in ('media_http_401', 'media_http_403')):
        return 'authentication'
    if any(code in error for code in ('media_http_404', 'media_http_410')):
        return 'source_unavailable'
    if 'size_limit' in error or 'too_large' in error:
        return 'size_limit'
    if 'timeout' in error.lower():
        return 'timeout'
    if 'reference_missing' in error or 'bytes_missing' in error:
        return 'missing_reference_or_bytes'
    if any(code in error for code in ('invalid', 'mismatch', 'empty', 'not_image')):
        return 'invalid_content'
    if 'local_io' in error or any(code in error for code in ('OSError', 'PermissionError', 'FileNotFoundError')):
        return 'local_storage'
    if any(code in error for code in ('network', 'transport', 'media_http_')):
        return 'transport'
    return 'unknown'


def _upsert_event(con: sqlite3.Connection, message: dict, seen_at: str) -> bool:
    message_id = str(message.get("id") or "").strip()
    chat_id = str(message.get("chat_id") or "").strip()
    direction = str(message.get("direction") or "").strip()
    if not message_id or not chat_id or direction not in ("guest", "oa"):
        raise LocalStoreError("event_identity_invalid")
    existed = con.execute(
        "SELECT 1 FROM line_messages WHERE message_id=?", (message_id,)
    ).fetchone() is not None
    source_url, _ = _media_source(message)
    needs_browser_media = browser_media_required(message)
    media_status = "pending" if source_url or needs_browser_media or message.get("_local_media_base64") else "none"
    raw_message = {
        key: value for key, value in message.items() if not str(key).startswith("_local_")
    }
    con.execute(
        """
        INSERT INTO line_messages (
          message_id, chat_id, nickname, message_timestamp, message_time,
          direction, message_type, text_content, package_id, sticker_id,
          sticker_resource_type, sticker_keywords_json, sticker_text,
          event_type, source_user_id, send_id, biz_id, quote_token,
          file_name, file_size, content_provider_type, original_content_url,
          preview_image_url, content_hash, media_status, raw_json, first_seen_at, last_seen_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(message_id) DO UPDATE SET
          chat_id=excluded.chat_id,
          nickname=COALESCE(NULLIF(TRIM(excluded.nickname), ''), line_messages.nickname),
          message_timestamp=COALESCE(excluded.message_timestamp, line_messages.message_timestamp),
          message_time=COALESCE(excluded.message_time, line_messages.message_time),
          direction=excluded.direction,
          message_type=COALESCE(excluded.message_type, line_messages.message_type),
          text_content=COALESCE(excluded.text_content, line_messages.text_content),
          package_id=COALESCE(excluded.package_id, line_messages.package_id),
          sticker_id=COALESCE(excluded.sticker_id, line_messages.sticker_id),
          sticker_resource_type=COALESCE(excluded.sticker_resource_type, line_messages.sticker_resource_type),
          sticker_keywords_json=excluded.sticker_keywords_json,
          sticker_text=COALESCE(excluded.sticker_text, line_messages.sticker_text),
          event_type=COALESCE(excluded.event_type, line_messages.event_type),
          source_user_id=COALESCE(excluded.source_user_id, line_messages.source_user_id),
          send_id=COALESCE(excluded.send_id, line_messages.send_id),
          biz_id=COALESCE(excluded.biz_id, line_messages.biz_id),
          quote_token=COALESCE(excluded.quote_token, line_messages.quote_token),
          file_name=COALESCE(excluded.file_name, line_messages.file_name),
          file_size=COALESCE(excluded.file_size, line_messages.file_size),
          content_provider_type=COALESCE(excluded.content_provider_type, line_messages.content_provider_type),
          original_content_url=COALESCE(excluded.original_content_url, line_messages.original_content_url),
          preview_image_url=COALESCE(excluded.preview_image_url, line_messages.preview_image_url),
          content_hash=COALESCE(excluded.content_hash, line_messages.content_hash),
          media_status=CASE
            WHEN line_messages.media_status='ready' THEN 'ready'
            WHEN excluded.media_status='pending' THEN 'pending'
            ELSE line_messages.media_status
          END,
          raw_json=excluded.raw_json,
          last_seen_at=excluded.last_seen_at
        """,
        (
            message_id,
            chat_id,
            message.get("nickname"),
            message.get("timestamp"),
            message.get("msg_time"),
            direction,
            message.get("msg_type"),
            message.get("text"),
            message.get("package_id"),
            message.get("sticker_id"),
            message.get("sticker_resource_type"),
            json.dumps(message.get("sticker_keywords") or [], ensure_ascii=False),
            message.get("sticker_text"),
            message.get("event_type"),
            message.get("source_user_id"),
            message.get("send_id"),
            message.get("biz_id"),
            message.get("quote_token"),
            message.get("file_name"),
            message.get("file_size"),
            message.get("content_provider_type"),
            message.get("original_content_url"),
            message.get("preview_image_url"),
            message.get("content_hash"),
            media_status,
            json.dumps(raw_message, ensure_ascii=False, separators=(",", ":")),
            seen_at,
            seen_at,
        ),
    )
    return not existed


def ingest_messages(
    messages: Iterable[dict],
    *,
    run_at: str,
    db_path: Path = DEFAULT_DB_PATH,
    media_dir: Path = DEFAULT_MEDIA_DIR,
    archive_dir: Path | None = DEFAULT_ARCHIVE_DIR,
    download_media: bool = True,
    opener: Callable = urllib.request.urlopen,
) -> dict:
    rows = [item for item in messages if isinstance(item, dict)]
    report = {
        "seen": len(rows),
        "new": 0,
        "duplicates": 0,
        "media_ready": 0,
        "media_failed": 0,
        "media_error_counts": {},
        "archive_failed": 0,
        "failed_chat_ids": [],
        "new_messages": [],
    }
    failed_chats: set[str] = set()
    con = _connect(Path(db_path))
    try:
        for message in rows:
            is_new = _upsert_event(con, message, run_at)
            if is_new:
                report["new"] += 1
                report["new_messages"].append(message)
            else:
                report["duplicates"] += 1
        con.commit()

        if download_media:
            for message in rows:
                source_url, expected_mime = _media_source(message)
                encoded_media = str(message.get("_local_media_base64") or "").strip()
                embedded_mime = str(message.get("_local_media_mime") or "").strip()
                needs_browser_media = browser_media_required(message)
                if not source_url and not encoded_media and not needs_browser_media:
                    continue
                message_id = str(message.get("id") or "").strip()
                chat_id = str(message.get("chat_id") or "").strip()
                message_type = str(message.get("msg_type") or "")
                existing = con.execute(
                    "SELECT local_media_path, media_status FROM line_messages WHERE message_id=?",
                    (message_id,),
                ).fetchone()
                existing_path = Path(str(existing["local_media_path"])) if existing and existing["local_media_path"] else None
                try:
                    if existing_path is not None and existing_path.is_file() and existing_path.stat().st_size > 0:
                        path = existing_path
                        mime_type, byte_length, sha256 = inspect_media_file(path, message_type, embedded_mime or expected_mime)
                    elif message.get('_local_media_file'):
                        path = Path(str(message['_local_media_file'])).resolve()
                        if not path.is_relative_to(Path(media_dir).resolve()):
                            raise LocalStoreError('media_local_path_invalid')
                        mime_type, byte_length, sha256 = inspect_media_file(path, message_type, embedded_mime)
                    elif message.get('_local_media_error'):
                        raise LocalStoreError(str(message['_local_media_error']))
                    elif encoded_media:
                        safe_id = _safe_id(message_id)
                        path, mime_type, byte_length, sha256 = _write_embedded_media(
                            encoded_media,
                            Path(media_dir) / safe_id,
                            message_type,
                            embedded_mime,
                        )
                    elif source_url:
                        safe_id = _safe_id(message_id)
                        base_name = f"sticker_{message.get('sticker_id')}" if message_type == "sticker" else safe_id
                        path, mime_type, byte_length, sha256 = _download_media(
                            source_url,
                            Path(media_dir) / base_name,
                            message_type,
                            expected_mime,
                            opener=opener,
                        )
                    else:
                        raise LocalStoreError("browser_media_bytes_missing")
                    archive_path = None
                    archive_status = "not_configured"
                    archive_error = None
                    if archive_dir is not None:
                        try:
                            archive_path = _archive_path(Path(archive_dir), message, path)
                            _copy_archive(path, archive_path)
                            archive_status = "ready"
                        except Exception as exc:
                            archive_status = "failed"
                            archive_error = f"{type(exc).__name__}:{exc}"[:500]
                            report["archive_failed"] += 1
                    con.execute(
                        """
                        UPDATE line_messages SET local_media_path=?, archive_media_path=?,
                          media_mime_type=?, media_byte_length=?, media_sha256=?,
                          media_status='ready', archive_status=?, media_error=?
                        WHERE message_id=?
                        """,
                        (
                            str(path),
                            str(archive_path) if archive_path else None,
                            mime_type,
                            byte_length,
                            sha256,
                            archive_status,
                            archive_error,
                            message_id,
                        ),
                    )
                    con.commit()
                    report["media_ready"] += 1
                except Exception as exc:
                    error = f"{type(exc).__name__}:{exc}"[:500]
                    con.execute(
                        "UPDATE line_messages SET media_status='failed', media_error=? WHERE message_id=?",
                        (error, message_id),
                    )
                    con.commit()
                    report["media_failed"] += 1
                    category = media_error_category(error)
                    counts = report['media_error_counts']
                    counts[category] = counts.get(category, 0) + 1
                    if chat_id:
                        failed_chats.add(chat_id)

        report["failed_chat_ids"] = sorted(failed_chats)
        detail = {key: value for key, value in report.items() if key != "new_messages"}
        con.execute(
            """
            INSERT OR REPLACE INTO line_scan_runs
              (run_at, completed_at, messages_seen, messages_new, media_ready,
               media_failed, archive_failed, ok, detail_json)
            VALUES (?,?,?,?,?,?,?,?,?)
            """,
            (
                run_at,
                utc_now(),
                report["seen"],
                report["new"],
                report["media_ready"],
                report["media_failed"],
                report["archive_failed"],
                0 if report["media_failed"] else 1,
                json.dumps(detail, ensure_ascii=False, separators=(",", ":")),
            ),
        )
        con.commit()
        return report
    finally:
        con.close()


def local_media_exists(message_id: str, db_path: Path = DEFAULT_DB_PATH) -> bool:
    con = _connect(Path(db_path))
    try:
        row = con.execute(
            "SELECT local_media_path, media_status FROM line_messages WHERE message_id=?",
            (str(message_id or "").strip(),),
        ).fetchone()
        if not row or row["media_status"] != "ready" or not row["local_media_path"]:
            return False
        path = Path(str(row["local_media_path"]))
        return path.is_file() and path.stat().st_size > 0
    finally:
        con.close()


def pending_cloud_messages(db_path: Path = DEFAULT_DB_PATH, limit: int = 500) -> list[dict]:
    return _pending_messages("cloud_synced_at", db_path=db_path, limit=limit)


def pending_workflow_messages(db_path: Path = DEFAULT_DB_PATH, limit: int = 500) -> list[dict]:
    return _pending_messages("workflow_synced_at", db_path=db_path, limit=limit)


STORED_EVENT_COLUMNS = """
    raw_json,
    COALESCE(NULLIF(TRIM(nickname), ''), (
      SELECT known.nickname FROM line_messages AS known
      WHERE known.chat_id=line_messages.chat_id AND NULLIF(TRIM(known.nickname), '') IS NOT NULL
      ORDER BY known.last_seen_at DESC, known.message_id DESC LIMIT 1
    )) AS nickname
"""


def _stored_event(row) -> dict | None:
    """Keep durable chat metadata when a later scan's raw event omits it.

    Raw payloads remain untouched in the ledger; only the read model is hydrated.
    """
    item = json.loads(row["raw_json"])
    if isinstance(item, dict) and row["nickname"]:
        item["nickname"] = row["nickname"]
    return item if isinstance(item, dict) else None


def messages_with_chat_context(
    messages: Iterable[dict],
    *,
    db_path: Path = DEFAULT_DB_PATH,
    lookback_ms: int = 24 * 60 * 60 * 1000,
    limit: int = 2000,
) -> list[dict]:
    """Return the selected events together with later events from their chats.

    Workflow delivery is tracked per LINE message.  A guest event can therefore
    be the only unsynced row even though a later OA reply from the same chat was
    already delivered.  Importing that guest row alone loses the evidence that
    it has already been answered and can recreate a stale review item.

    Load local chat context from shortly before the oldest selected event through
    the newest locally stored event.  LINE message IDs remain the deduplication
    key, so including already-synced context is safe and makes reconciliation
    deterministic.
    """
    selected = [item for item in messages if isinstance(item, dict) and item.get("id")]
    if not selected:
        return []

    chat_starts: dict[str, int] = {}
    for item in selected:
        chat_id = str(item.get("chat_id") or "").strip()
        if not chat_id:
            continue
        try:
            timestamp = int(item.get("timestamp"))
        except (TypeError, ValueError):
            timestamp = 0
        current = chat_starts.get(chat_id)
        if current is None or timestamp < current:
            chat_starts[chat_id] = timestamp
    if not chat_starts:
        return selected

    con = _connect(Path(db_path))
    try:
        rows = []
        remaining = max(1, min(int(limit), 10000))
        for chat_id, start_ms in sorted(chat_starts.items()):
            if remaining <= 0:
                break
            since_ms = max(0, start_ms - max(0, int(lookback_ms))) if start_ms else 0
            chat_rows = con.execute(
                f"""
                SELECT {STORED_EVENT_COLUMNS} FROM line_messages
                WHERE chat_id = ? AND COALESCE(message_timestamp, 0) >= ?
                ORDER BY COALESCE(message_timestamp, 0) ASC, message_id ASC
                LIMIT ?
                """,
                (chat_id, since_ms, min(remaining, 500)),
            ).fetchall()
            rows.extend(chat_rows)
            remaining -= len(chat_rows)
    finally:
        con.close()

    result: list[dict] = []
    seen: set[str] = set()
    for row in rows:
        try:
            item = _stored_event(row)
        except (TypeError, json.JSONDecodeError):
            continue
        message_id = str(item.get("id") or "").strip() if isinstance(item, dict) else ""
        if not message_id or message_id in seen:
            continue
        seen.add(message_id)
        result.append(item)
    for item in selected:
        message_id = str(item.get("id") or "").strip()
        if message_id and message_id not in seen:
            seen.add(message_id)
            result.append(item)
    result.sort(key=lambda item: (int(item.get("timestamp") or 0), str(item.get("id") or "")))
    return result


def stored_messages_by_ids(
    message_ids: Iterable[str], *, db_path: Path = DEFAULT_DB_PATH
) -> list[dict]:
    ids = sorted({str(value or "").strip() for value in message_ids} - {""})
    if not ids:
        return []
    con = _connect(Path(db_path))
    try:
        rows = []
        for start in range(0, len(ids), 400):
            chunk = ids[start : start + 400]
            placeholders = ",".join("?" for _ in chunk)
            rows.extend(
                con.execute(
                    f"SELECT {STORED_EVENT_COLUMNS} FROM line_messages WHERE message_id IN ({placeholders})",
                    chunk,
                ).fetchall()
            )
    finally:
        con.close()
    result = []
    for row in rows:
        try:
            item = _stored_event(row)
        except (TypeError, json.JSONDecodeError):
            continue
        if isinstance(item, dict):
            result.append(item)
    result.sort(key=lambda item: (int(item.get("timestamp") or 0), str(item.get("id") or "")))
    return result


def _pending_messages(sync_column: str, *, db_path: Path, limit: int) -> list[dict]:
    if sync_column not in {"cloud_synced_at", "workflow_synced_at"}:
        raise ValueError("unsupported sync column")
    con = _connect(Path(db_path))
    try:
        rows = con.execute(
            f"""
            SELECT {STORED_EVENT_COLUMNS} FROM line_messages
            WHERE {sync_column} IS NULL
            ORDER BY COALESCE(message_timestamp, 0) ASC, message_id ASC
            LIMIT ?
            """,
            (max(1, min(int(limit), 2000)),),
        ).fetchall()
        result: list[dict] = []
        for row in rows:
            try:
                item = _stored_event(row)
            except (TypeError, json.JSONDecodeError):
                continue
            if isinstance(item, dict):
                result.append(item)
        return result
    finally:
        con.close()


def mark_cloud_synced(
    message_ids: Iterable[str],
    *,
    synced_at: str,
    db_path: Path = DEFAULT_DB_PATH,
) -> int:
    return _mark_synced(
        "cloud_synced_at", message_ids, synced_at=synced_at, db_path=db_path
    )


def mark_workflow_synced(
    message_ids: Iterable[str],
    *,
    synced_at: str,
    db_path: Path = DEFAULT_DB_PATH,
) -> int:
    return _mark_synced(
        "workflow_synced_at", message_ids, synced_at=synced_at, db_path=db_path
    )


def _mark_synced(
    sync_column: str,
    message_ids: Iterable[str],
    *,
    synced_at: str,
    db_path: Path,
) -> int:
    if sync_column not in {"cloud_synced_at", "workflow_synced_at"}:
        raise ValueError("unsupported sync column")
    ids = [str(value).strip() for value in message_ids if str(value).strip()]
    if not ids:
        return 0
    con = _connect(Path(db_path))
    try:
        changed = 0
        for start in range(0, len(ids), 400):
            chunk = ids[start : start + 400]
            placeholders = ",".join("?" for _ in chunk)
            cursor = con.execute(
                f"UPDATE line_messages SET {sync_column}=? WHERE message_id IN ({placeholders})",
                (synced_at, *chunk),
            )
            changed += max(0, int(cursor.rowcount or 0))
        con.commit()
        return changed
    finally:
        con.close()


def import_jsonl(path: Path, *, db_path: Path) -> dict:
    total = 0
    new = 0
    batch: list[dict] = []
    with io.open(path, "r", encoding="utf-8") as source:
        for line in source:
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(item, dict):
                continue
            batch.append(item)
            if len(batch) >= 500:
                result = ingest_messages(
                    batch,
                    run_at=utc_now(),
                    db_path=db_path,
                    archive_dir=None,
                    download_media=False,
                )
                total += result["seen"]
                new += result["new"]
                batch = []
    if batch:
        result = ingest_messages(
            batch,
            run_at=utc_now(),
            db_path=db_path,
            archive_dir=None,
            download_media=False,
        )
        total += result["seen"]
        new += result["new"]
    con = _connect(Path(db_path))
    try:
        con.execute(
            "UPDATE line_messages SET cloud_synced_at='legacy_stream_import', "
            "workflow_synced_at='legacy_stream_import' "
            "WHERE cloud_synced_at IS NULL OR workflow_synced_at IS NULL"
        )
        con.commit()
    finally:
        con.close()
    return {"seen": total, "new": new}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ExampleBnB local LINE event store")
    parser.add_argument("--import-jsonl", type=Path)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    args = parser.parse_args(argv)
    if not args.import_jsonl:
        parser.error("--import-jsonl is required")
    result = import_jsonl(args.import_jsonl, db_path=args.db)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
