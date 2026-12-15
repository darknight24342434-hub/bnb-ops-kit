#!/usr/bin/env python3
"""Cross-platform operational alert notifier (Telegram / ntfy / Generic Webhook).

All credentials are read from environment variables (never hardcoded):
  - TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
  - NTFY_SERVER (default https://ntfy.sh), NTFY_TOPIC, NTFY_TOKEN (optional)
  - NOTIFY_WEBHOOK_URL (optional generic JSON webhook)
  - NOTIFY_MUTE_INFO=1 (optional: suppress info-level notifications)
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable


@dataclass
class NotifyResult:
    ok: bool
    channel: str
    detail: str


def send_telegram(
    message: str,
    *,
    bot_token: str | None = None,
    chat_id: str | None = None,
    timeout: float = 15.0,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> NotifyResult:
    token = (bot_token if bot_token is not None else os.environ.get("TELEGRAM_BOT_TOKEN", "")).strip()
    target = (chat_id if chat_id is not None else os.environ.get("TELEGRAM_CHAT_ID", "")).strip()
    if not token or not target:
        return NotifyResult(False, "telegram", "not_configured")
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = urllib.parse.urlencode(
        {"chat_id": target, "text": message, "disable_web_page_preview": "true"}
    ).encode("utf-8")
    req = urllib.request.Request(url, data=payload, method="POST")
    try:
        with opener(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= status < 300:
                return NotifyResult(True, "telegram", f"HTTP {status}")
            return NotifyResult(False, "telegram", f"HTTP {status}")
    except urllib.error.HTTPError as exc:
        return NotifyResult(False, "telegram", f"HTTP {exc.code}")
    except Exception as exc:
        return NotifyResult(False, "telegram", type(exc).__name__)


def send_ntfy(
    message: str,
    level: str = "info",
    *,
    server: str | None = None,
    topic: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> NotifyResult:
    srv = (server if server is not None else os.environ.get("NTFY_SERVER", "https://ntfy.sh")).strip().rstrip("/")
    tp = (topic if topic is not None else os.environ.get("NTFY_TOPIC", "")).strip().lstrip("/")
    if not srv or not tp:
        return NotifyResult(False, "ntfy", "not_configured")
    headers = {
        "Title": f"BnB Ops ({level})",
        "Priority": "urgent" if level == "urgent" else "default",
        "Content-Type": "text/plain; charset=utf-8",
    }
    auth_token = (token if token is not None else os.environ.get("NTFY_TOKEN", "")).strip()
    if auth_token:
        headers["Authorization"] = f"Bearer {auth_token}"
    req = urllib.request.Request(f"{srv}/{tp}", data=message.encode("utf-8"), headers=headers, method="POST")
    try:
        with opener(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= status < 300:
                return NotifyResult(True, "ntfy", f"HTTP {status}")
            return NotifyResult(False, "ntfy", f"HTTP {status}")
    except urllib.error.HTTPError as exc:
        return NotifyResult(False, "ntfy", f"HTTP {exc.code}")
    except Exception as exc:
        return NotifyResult(False, "ntfy", type(exc).__name__)


def send_webhook(
    message: str,
    level: str = "info",
    *,
    webhook_url: str | None = None,
    timeout: float = 15.0,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> NotifyResult:
    url = (webhook_url if webhook_url is not None else os.environ.get("NOTIFY_WEBHOOK_URL", "")).strip()
    if not url:
        return NotifyResult(False, "webhook", "not_configured")
    body = json.dumps({"level": level, "message": message}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with opener(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= status < 300:
                return NotifyResult(True, "webhook", f"HTTP {status}")
            return NotifyResult(False, "webhook", f"HTTP {status}")
    except urllib.error.HTTPError as exc:
        return NotifyResult(False, "webhook", f"HTTP {exc.code}")
    except Exception as exc:
        return NotifyResult(False, "webhook", type(exc).__name__)


def dispatch_alert(
    message: str,
    level: str = "urgent",
    *,
    dry_run: bool = False,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> NotifyResult:
    if level == "info" and os.environ.get("NOTIFY_MUTE_INFO", "0") == "1":
        return NotifyResult(True, "suppressed", "info_muted")
    if dry_run:
        return NotifyResult(True, "dry_run", f"chars={len(message)}")
    for fn in (
        lambda: send_telegram(message, opener=opener),
        lambda: send_ntfy(message, level=level, opener=opener),
        lambda: send_webhook(message, level=level, opener=opener),
    ):
        res = fn()
        if res.ok:
            return res
    return NotifyResult(False, "chain", "all_channels_unavailable_or_failed")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Send an operational alert via Telegram, ntfy, or webhook.")
    parser.add_argument("--level", choices=("urgent", "info"), default="urgent")
    parser.add_argument("--message", "-m", default="", help="Alert message (or read from stdin when omitted)")
    parser.add_argument("--dry-run", action="store_true", help="Validate and log without sending")
    args = parser.parse_args(argv)

    text = args.message.strip() or sys.stdin.read().strip()
    if not text:
        print(json.dumps({"ok": False, "channel": "input", "detail": "empty_message"}))
        return 2

    res = dispatch_alert(text, level=args.level, dry_run=args.dry_run)
    print(json.dumps({"ok": res.ok, "channel": res.channel, "detail": res.detail}, ensure_ascii=False))
    return 0 if res.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
