from __future__ import annotations

import json
import unittest
from unittest.mock import patch

import notify


class _FakeResponse:
    def __init__(self, status: int = 200) -> None:
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class NotifyTests(unittest.TestCase):
    def test_dry_run_succeeds_without_network(self) -> None:
        res = notify.dispatch_alert("test alert", level="urgent", dry_run=True)
        self.assertTrue(res.ok)
        self.assertEqual(res.channel, "dry_run")

    def test_info_muted_when_env_set(self) -> None:
        with patch.dict("os.environ", {"NOTIFY_MUTE_INFO": "1"}, clear=False):
            res = notify.dispatch_alert("routine check", level="info")
        self.assertTrue(res.ok)
        self.assertEqual(res.channel, "suppressed")

    def test_telegram_fallback_to_ntfy(self) -> None:
        calls: list[str] = []

        def fake_open(req, timeout=15.0):
            calls.append(req.full_url)
            return _FakeResponse(200)

        with patch.dict(
            "os.environ",
            {
                "TELEGRAM_BOT_TOKEN": "",
                "TELEGRAM_CHAT_ID": "",
                "NTFY_SERVER": "https://ntfy.example.test",
                "NTFY_TOPIC": "example-bnb-alerts",
            },
            clear=False,
        ):
            res = notify.dispatch_alert("service restarted", level="urgent", opener=fake_open)

        self.assertTrue(res.ok)
        self.assertEqual(res.channel, "ntfy")
        self.assertEqual(calls, ["https://ntfy.example.test/example-bnb-alerts"])

    def test_main_outputs_json_on_dry_run(self) -> None:
        from io import StringIO
        buf = StringIO()
        with patch("sys.stdout", buf):
            code = notify.main(["--level", "urgent", "--message", "ping", "--dry-run"])
        self.assertEqual(code, 0)
        payload = json.loads(buf.getvalue())
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["channel"], "dry_run")


if __name__ == "__main__":
    unittest.main()
