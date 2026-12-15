from __future__ import annotations

import hashlib
import base64
import io
import json
import pathlib
import sqlite3
import sys
import tempfile
import unittest


SCRIPTS = pathlib.Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import line_local_store as store


class FakeResponse(io.BytesIO):
    def __init__(self, body: bytes, content_type: str):
        super().__init__(body)
        self.headers = {"Content-Type": content_type}

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        self.close()
        return False


def event(message_id: str = "m1", message_type: str = "text") -> dict:
    return {
        "id": message_id,
        "chat_id": "chat-1",
        "nickname": "guest",
        "timestamp": 1786300000000,
        "msg_time": "2026-08-09T16:00:00.000Z",
        "direction": "guest",
        "msg_type": message_type,
        "text": "hello" if message_type == "text" else None,
        "event_type": "message",
    }


class LocalLineStoreTests(unittest.TestCase):
    def test_missing_raw_nickname_keeps_durable_group_metadata_in_all_read_paths(self):
        original = {**event(), "chat_id": "Cfixture", "nickname": "民宿房務群"}
        for nickname in ("民宿房務群", None, "", "   "):
            store.ingest_messages(
                [{**original, "nickname": nickname}], run_at="2026-11-01T01:00:00Z",
                db_path=self.db, media_dir=self.media, archive_dir=self.archive,
            )
            readers = (
                store.pending_cloud_messages(self.db),
                store.pending_workflow_messages(self.db),
                store.stored_messages_by_ids([original["id"]], db_path=self.db),
                store.messages_with_chat_context([original], db_path=self.db),
            )
            for rows in readers:
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["nickname"], "民宿房務群")
                self.assertEqual(rows[0]["text"], original["text"])
                self.assertEqual(rows[0]["chat_id"], original["chat_id"])
            with sqlite3.connect(self.db) as con:
                raw = json.loads(con.execute("SELECT raw_json FROM line_messages").fetchone()[0])
                self.assertEqual(raw["nickname"], nickname)  # Evidence is not rewritten.
            con.close()

        unnamed = {**original, "id": "new-unnamed", "nickname": None, "timestamp": original["timestamp"] + 86400000}
        store.ingest_messages([unnamed], run_at="2026-11-02T01:00:00Z", db_path=self.db,
                              media_dir=self.media, archive_dir=self.archive)
        rows = store.stored_messages_by_ids(["new-unnamed"], db_path=self.db)
        self.assertEqual(rows[0]["nickname"], "民宿房務群")
        rows = store.messages_with_chat_context([unnamed], db_path=self.db, lookback_ms=0)
        self.assertEqual(rows[0]["nickname"], "民宿房務群")

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.db = self.root / "line.sqlite3"
        self.media = self.root / "media"
        self.archive = self.root / "archive"

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_message_id_is_durable_deduplication_key_and_cloud_outbox(self) -> None:
        first = store.ingest_messages(
            [event()], run_at="2026-08-10T00:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        second = store.ingest_messages(
            [event()], run_at="2026-08-10T00:01:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        self.assertEqual(first["new"], 1)
        self.assertEqual(second["new"], 0)
        self.assertEqual(second["duplicates"], 1)
        self.assertEqual([item["id"] for item in store.pending_cloud_messages(self.db)], ["m1"])
        self.assertEqual(
            store.mark_cloud_synced(["m1"], synced_at="2026-08-10T00:02:00Z", db_path=self.db),
            1,
        )
        self.assertEqual(store.pending_cloud_messages(self.db), [])
        self.assertEqual([item["id"] for item in store.pending_workflow_messages(self.db)], ["m1"])
        self.assertEqual(
            store.mark_workflow_synced(["m1"], synced_at="2026-08-10T00:03:00Z", db_path=self.db),
            1,
        )
        self.assertEqual(store.pending_workflow_messages(self.db), [])
        con = sqlite3.connect(self.db)
        try:
            self.assertEqual(con.execute("SELECT COUNT(*) FROM line_messages").fetchone()[0], 1)
        finally:
            con.close()

    def test_original_image_is_written_to_internal_spool_then_external_archive(self) -> None:
        png = b"\x89PNG\r\n\x1a\n" + b"original-image-bytes"
        item = event("image-1", "image")
        item["original_content_url"] = "https://manager.line-scdn.net/signed-original"
        item["content_provider_type"] = "external"

        def opener(request, timeout):
            self.assertEqual(request.full_url, item["original_content_url"])
            self.assertGreater(timeout, 0)
            return FakeResponse(png, "image/png")

        result = store.ingest_messages(
            [item], run_at="2026-08-10T00:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive, opener=opener,
        )
        self.assertEqual(result["media_ready"], 1)
        self.assertEqual(result["media_failed"], 0)
        con = sqlite3.connect(self.db)
        try:
            row = con.execute(
                "SELECT local_media_path, archive_media_path, media_sha256, media_status, archive_status "
                "FROM line_messages WHERE message_id='image-1'"
            ).fetchone()
        finally:
            con.close()
        local_path = pathlib.Path(row[0])
        archive_path = pathlib.Path(row[1])
        self.assertEqual(local_path.read_bytes(), png)
        self.assertEqual(archive_path.read_bytes(), png)
        self.assertEqual(row[2], hashlib.sha256(png).hexdigest())
        self.assertEqual(row[3:], ("ready", "ready"))

    def test_failed_original_download_keeps_event_and_blocks_chat_cursor(self) -> None:
        item = event("image-failed", "image")
        item["original_content_url"] = "https://manager.line-scdn.net/expired"

        def opener(request, timeout):
            raise OSError("offline")

        result = store.ingest_messages(
            [item], run_at="2026-08-10T00:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive, opener=opener,
        )
        self.assertEqual(result["media_failed"], 1)
        self.assertEqual(result["failed_chat_ids"], ["chat-1"])
        con = sqlite3.connect(self.db)
        try:
            row = con.execute(
                "SELECT media_status, raw_json FROM line_messages WHERE message_id='image-failed'"
            ).fetchone()
        finally:
            con.close()
        self.assertEqual(row[0], "failed")
        self.assertEqual(json.loads(row[1])["id"], "image-failed")

    def test_authenticated_browser_media_bytes_are_persisted_without_cookies(self) -> None:
        jpeg = b"\xff\xd8\xff" + b"line-hosted-original"
        item = event("line-image-1", "image")
        item["content_provider_type"] = "line"
        item["content_hash"] = "opaque-content-hash"
        item["_local_media_base64"] = base64.b64encode(jpeg).decode("ascii")
        item["_local_media_mime"] = "image/jpeg"
        result = store.ingest_messages(
            [item], run_at="2026-08-10T00:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        self.assertEqual(result["media_ready"], 1)
        self.assertEqual(result["media_failed"], 0)
        path = self.media / "line-image-1.jpg"
        self.assertEqual(path.read_bytes(), jpeg)
        con = sqlite3.connect(self.db)
        try:
            raw = con.execute(
                "SELECT raw_json FROM line_messages WHERE message_id='line-image-1'"
            ).fetchone()[0]
        finally:
            con.close()
        self.assertNotIn("_local_media_base64", json.loads(raw))

    def test_line_hosted_image_without_browser_bytes_is_retried(self) -> None:
        item = event("line-image-missing", "image")
        item["content_provider_type"] = "line"
        item["content_hash"] = "opaque-content-hash"
        result = store.ingest_messages(
            [item], run_at="2026-08-10T00:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        self.assertEqual(result["media_failed"], 1)
        self.assertEqual(result["failed_chat_ids"], ["chat-1"])

    def test_line_hosted_video_uses_authenticated_browser_bytes(self) -> None:
        mp4 = b"\x00\x00\x00\x18ftypmp42" + b"line-hosted-video"
        item = event("line-video-1", "video")
        item["content_provider_type"] = "line"
        item["content_hash"] = "opaque-video-content-hash"
        item["_local_media_base64"] = base64.b64encode(mp4).decode("ascii")
        item["_local_media_mime"] = "video/mp4"
        result = store.ingest_messages(
            [item], run_at="2026-08-17T16:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        self.assertEqual(result["media_ready"], 1)
        self.assertEqual(result["media_failed"], 0)
        self.assertEqual((self.media / "line-video-1.mp4").read_bytes(), mp4)

    def test_line_hosted_video_without_browser_bytes_is_a_failure_not_none(self) -> None:
        item = event("line-video-missing", "video")
        item["content_provider_type"] = "line"
        item["content_hash"] = "opaque-video-content-hash"
        result = store.ingest_messages(
            [item], run_at="2026-08-17T16:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        self.assertEqual(result["media_failed"], 1)
        self.assertEqual(result["failed_chat_ids"], ["chat-1"])
        con = sqlite3.connect(self.db)
        try:
            status = con.execute(
                "SELECT media_status FROM line_messages WHERE message_id='line-video-missing'"
            ).fetchone()[0]
        finally:
            con.close()
        self.assertEqual(status, "failed")

    def test_legacy_stream_import_deduplicates_without_replaying_to_cloud(self) -> None:
        stream = self.root / "stream.jsonl"
        stream.write_text(
            json.dumps(event("old-1"), ensure_ascii=False) + "\n" +
            json.dumps(event("old-1"), ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        result = store.import_jsonl(stream, db_path=self.db)
        self.assertEqual(result, {"seen": 2, "new": 1})
        self.assertEqual(store.pending_cloud_messages(self.db), [])
        self.assertEqual(store.pending_workflow_messages(self.db), [])

    def test_workflow_context_includes_already_synced_later_oa_reply(self) -> None:
        guest = event("guest-pending")
        guest["timestamp"] = 1786672200000
        guest["msg_time"] = "2026-08-14T01:50:00.000Z"
        owner = event("owner-already-synced")
        owner.update({
            "timestamp": 1786672260000,
            "msg_time": "2026-08-14T01:51:00.000Z",
            "direction": "oa",
            "text": "已經人工回覆",
            "send_id": "owner-send",
            "biz_id": "owner-biz",
        })
        store.ingest_messages(
            [guest, owner], run_at="2026-08-14T02:00:00Z", db_path=self.db,
            media_dir=self.media, archive_dir=self.archive,
        )
        store.mark_workflow_synced(
            ["owner-already-synced"], synced_at="2026-08-14T02:01:00Z", db_path=self.db,
        )

        pending = store.pending_workflow_messages(self.db)
        self.assertEqual([item["id"] for item in pending], ["guest-pending"])
        context = store.messages_with_chat_context(pending, db_path=self.db)
        self.assertEqual(
            [item["id"] for item in context],
            ["guest-pending", "owner-already-synced"],
        )
        stored = store.stored_messages_by_ids(["guest-pending"], db_path=self.db)
        self.assertEqual([item["id"] for item in stored], ["guest-pending"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
