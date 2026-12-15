# -*- coding: utf-8 -*-
"""Keep at least one usable LINE OA tab available in the resident local-node Chrome.

This script only attaches to the existing CDP browser.  It never launches or
closes that browser and the only remote request it makes is a LINE same-origin
GET used to verify the authenticated session.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import pathlib
import urllib.request
from dataclasses import asdict, dataclass
from typing import Any
from urllib.parse import urlparse, quote

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from line_cdp import list_targets, evaluate_target


DEFAULT_CDP = "http://127.0.0.1:9222"
DEFAULT_BOT = os.environ.get("LINE_OA_BOT_ID", "U00000000000000000000000000000000")
LINE_HOST = "chat.line.biz"
LOGIN_HOSTS = {"access.line.me", "account.line.biz"}


@dataclass
class GuardResult:
    status: str
    detail: str
    created_tab: bool = False
    host: str = ""
    api_status: int | None = None


def host_of(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower()
    except Exception:
        return ""


def is_host(url: str, expected: str) -> bool:
    host = host_of(url)
    return host == expected or host.endswith("." + expected)


def login_ui_visible(page: Any) -> bool:
    if hasattr(page, 'login_ui_visible'):
        return page.login_ui_visible()
    selectors = (
        'input[type="password"]',
        'canvas[class*="qr" i]',
        'img[alt*="qr" i]',
        'button:has-text("Log in")',
        'button:has-text("Sign in")',
    )
    for selector in selectors:
        try:
            if page.locator(selector).first.is_visible(timeout=300):
                return True
        except Exception:
            pass
    return False


def probe_chat_api(page: Any, bot_id: str) -> tuple[int, bool]:
    result = page.evaluate(
        """async ({bot}) => {
          if (location.hostname !== 'chat.line.biz') {
            return {status: 0, validJson: false};
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          try {
            const url = '/api/v2/bots/' + encodeURIComponent(bot)
              + '/chats?folderType=ALL&limit=1';
            const response = await fetch(url, {
              method: 'GET', credentials: 'include', signal: controller.signal
            });
            let validJson = false;
            try {
              const body = await response.json();
              validJson = Boolean(body && Array.isArray(body.list));
            } catch (_) {}
            return {status: response.status, validJson};
          } catch (_) {
            return {status: 0, validJson: false};
          } finally {
            clearTimeout(timer);
          }
        }""",
        {"bot": bot_id},
    )
    return int(result.get("status", 0)), bool(result.get("validJson"))


def classify_chat_page(page: Any, bot_id: str, created: bool) -> GuardResult:
    # The direct adapter refreshes its URL with this same bounded page probe.
    visible_login = login_ui_visible(page)
    host = host_of(page.url)
    if any(host == item or host.endswith("." + item) for item in LOGIN_HOSTS):
        return GuardResult("LOGIN_REQUIRED", "redirected_to_login", created, host)
    if not is_host(page.url, LINE_HOST):
        return GuardResult("UNDETERMINED", "unexpected_host", created, host)
    if visible_login:
        return GuardResult("LOGIN_REQUIRED", "login_ui_visible", created, host)
    try:
        api_status, valid_json = probe_chat_api(page, bot_id)
    except Exception as exc:
        return GuardResult(
            "UNDETERMINED", "api_probe_" + type(exc).__name__, created, host
        )
    if api_status in (401, 403):
        return GuardResult("LOGIN_REQUIRED", "chat_api_unauthorized", created, host, api_status)
    if api_status == 200 and valid_json:
        status = "TAB_REOPENED" if created else "LOGIN_OK"
        detail = "new_tab_authenticated" if created else "existing_tab_authenticated"
        return GuardResult(status, detail, created, host, api_status)
    return GuardResult("UNDETERMINED", "chat_api_unexpected", created, host, api_status)


def ensure_line_tab(context: Any, bot_id: str) -> GuardResult:
    line_pages = [page for page in context.pages if is_host(page.url, LINE_HOST)]
    for page in line_pages:
        result = classify_chat_page(page, bot_id, created=False)
        if result.status in {"LOGIN_OK", "LOGIN_REQUIRED"}:
            return result

    # An unresponsive existing tab is not a missing tab. Never multiply tabs
    # on network/CDP/API errors (or use tab creation as a retry mechanism).
    if line_pages:
        return GuardResult('UNDETERMINED', 'existing_tab_probe_failed')

    page = context.new_page()
    created = True
    try:
        page.goto(
            f"https://{LINE_HOST}/{bot_id}",
            wait_until="domcontentloaded",
            timeout=30_000,
        )
        page.wait_for_timeout(2_000)
        result = classify_chat_page(page, bot_id, created=True)
        # Keep successful and login pages open.  Close only an unexpected page
        # so repeated checks cannot accumulate broken tabs.
        if result.status == "UNDETERMINED" and not page.is_closed():
            page.close()
        return result
    except Exception as exc:
        if created and not page.is_closed():
            page.close()
        return GuardResult(
            "UNDETERMINED", "tab_open_" + type(exc).__name__, True, host_of(page.url)
        )


class DirectPage:
    def __init__(self, target: dict):
        self.target = target
        self.url = str(target.get('url') or '')

    def evaluate(self, expression, argument=None):
        return evaluate_target(self.target, expression, argument, timeout=8)

    def login_ui_visible(self):
        state = self.evaluate("""() => {
          const visible = el => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
          return {url: location.href, visible: [...document.querySelectorAll('input[type="password"],canvas[class*="qr" i],img[alt*="qr" i]')].some(visible)
            || [...document.querySelectorAll('button')].some(el => visible(el) && /^(log in|sign in)$/i.test(el.textContent.trim()))};
        }""")
        if not isinstance(state, dict):
            raise ValueError('invalid page state')
        self.url = str(state.get('url') or '')
        return bool(state.get('visible'))


def close_created_target(cdp_url: str, target: dict) -> None:
    # Only a tab created by this invocation; never an existing user's tab.
    target_id = target.get('id')
    if not target_id:
        return
    try:
        request = cdp_url.rstrip('/') + '/json/close/' + quote(str(target_id), safe='')
        with urllib.request.urlopen(request, timeout=3):
            pass
    except Exception:
        pass  # The outer result stays UNDETERMINED, never a false success.


def run(cdp_url: str, bot_id: str, *, reopen_missing: bool = True) -> GuardResult:
    # Only the configured resident Chrome. No global Playwright auto-attach:
    # an unrelated unhealthy target can block that handshake indefinitely.
    try:
        parsed = urlparse(cdp_url)
        supported = parsed.scheme == 'http' and parsed.hostname in ('127.0.0.1', 'localhost', '::1') and parsed.port == 9222
    except ValueError:
        supported = False
    if not supported:
        return GuardResult('UNDETERMINED', 'unsupported_cdp_endpoint')
    try:
        targets = list_targets(cdp_url)
        pages = [t for t in targets if t.get('type') == 'page' and is_host(str(t.get('url', '')), LINE_HOST)]
        # Prefer the account-specific page, and bound work even if many tabs exist.
        pages.sort(key=lambda t: not urlparse(str(t.get('url', ''))).path.startswith('/' + bot_id))
        last = GuardResult('UNDETERMINED', 'existing_tab_probe_failed')
        for target in pages[:2]:
            try:
                last = classify_chat_page(DirectPage(target), bot_id, created=False)
            except Exception as exc:
                last = GuardResult('UNDETERMINED', 'page_probe_' + type(exc).__name__)
            if last.status in {'LOGIN_OK', 'LOGIN_REQUIRED'}:
                return last
        if pages:
            return last
        if any(t.get('type') == 'page' and host_of(str(t.get('url', ''))) in LOGIN_HOSTS for t in targets):
            return GuardResult('LOGIN_REQUIRED', 'existing_login_page')
        if not reopen_missing:
            return GuardResult('UNDETERMINED', 'line_tab_missing')
        url = 'https://' + LINE_HOST + '/' + bot_id
        request = urllib.request.Request(cdp_url.rstrip('/') + '/json/new?' + quote(url, safe=''), method='PUT')
        with urllib.request.urlopen(request, timeout=3) as response:
            target = json.load(response)
        try:
            page = DirectPage(target)
            time.sleep(2)
            result = classify_chat_page(page, bot_id, created=True)
        except Exception as exc:
            result = GuardResult('UNDETERMINED', 'tab_open_' + type(exc).__name__, True)
        if result.status == 'UNDETERMINED':
            close_created_target(cdp_url, target)
        return result
    except Exception as exc:
        return GuardResult("UNDETERMINED", "cdp_" + type(exc).__name__)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cdp", default=DEFAULT_CDP)
    parser.add_argument("--bot", default=DEFAULT_BOT)
    parser.add_argument('--no-reopen', action='store_true', help='Read-only diagnosis; never create a tab')
    args = parser.parse_args()
    result = run(args.cdp, args.bot, reopen_missing=not args.no_reopen)
    print(json.dumps(asdict(result), ensure_ascii=False, separators=(",", ":")))
    if result.status in {"LOGIN_OK", "TAB_REOPENED"}:
        return 0
    if result.status == "LOGIN_REQUIRED":
        return 2
    return 3


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
