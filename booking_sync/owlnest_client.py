# -*- coding: utf-8 -*-
"""OwlNest (奧丁丁) admin API 唯讀客戶端。

鐵則（寫死在程式裡，不是註解而已）:
  1. 只准 GET。`_GetOnlySession` 對任何非 GET 的動詞直接拋錯。
  2. 每一次請求都要看 body 的 status 欄位，不能只看 HTTP 碼。
     實測：未授權時是 HTTP 200 + {"status":30003,"msg":"Unauthenticated."}。
  3. 授權權杖只留在記憶體。不印、不寫檔、不進例外訊息（`_scrub` 兜底）。
  4. 任何非預期回應一律拋 `OwlNestError` 子類，訊息裡明講是哪一步。

授權取得（兩條路，預設先走輕的）:
  A. browserless —— 把 state.json 的「路徑」交給 Playwright 的
     `p.request.new_context(storage_state=...)`，再用 `req.storage_state()`
     從記憶體取 owlnest_admin_token cookie 值組成 Bearer 標頭。
     本模組從不自行開啟／讀取 state.json 檔案內容。
  B. browser —— 開 headless chromium 進後台首頁，攔 SPA 自己發的 XHR，
     原樣抄它的 authorization 標頭。A 失敗時自動退到這條。
"""
from __future__ import annotations

import os
import pathlib
import re
import time
from typing import Any, Callable, Iterable

import requests

PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[1]
DEFAULT_STATE_PATH = pathlib.Path(os.environ.get("PMS_STATE_PATH", str(PROJECT_ROOT / "data" / "pms_state.json")))

HOTEL_ID = int(os.environ.get('PMS_HOTEL_ID', '1000'))
API_BASE = "https://www.owlting.com/booking/v2/admin/hotels/{hotel_id}"
ADMIN_URL = "https://www.owlting.com/booking/admin/?l=zh_TW&p=dashboard"

TOKEN_COOKIE_NAME = "owlnest_admin_token"
OWLTING_HOST = "www.owlting.com"

STATUS_OK = 0
STATUS_UNAUTHENTICATED = 30003

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
)

_BEARER_RE = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._\-]+")
_COOKIE_RE = re.compile(r"(?i)owlnest_admin_(refresh_)?token=[^;\s]+")


# --------------------------------------------------------------------------- #
# 例外
# --------------------------------------------------------------------------- #
class OwlNestError(RuntimeError):
    """所有本模組錯誤的根。stage 一定講清楚是哪一步爆的。"""

    def __init__(self, stage: str, message: str) -> None:
        self.stage = stage
        super().__init__(f"[{stage}] {_scrub(message)}")


class OwlNestAuthError(OwlNestError):
    """授權失效：HTTP 200 但 body 說 Unauthenticated（status=30003）。"""


class OwlNestResponseError(OwlNestError):
    """回應形狀或 status 欄位非預期。"""


class OwlNestMethodError(OwlNestError):
    """有人想發非 GET 請求。"""


def _scrub(text: str) -> str:
    """把任何看起來像權杖的東西抹掉，兜底防止洩進例外訊息或 log。"""
    text = _BEARER_RE.sub("Bearer [REDACTED]", text)
    text = _COOKIE_RE.sub("owlnest_admin_token=[REDACTED]", text)
    return text


# --------------------------------------------------------------------------- #
# 授權標頭容器：repr/str 永遠不吐值
# --------------------------------------------------------------------------- #
class AuthHeaders:
    __slots__ = ("_headers", "method")

    def __init__(self, headers: dict[str, str], method: str) -> None:
        if not headers:
            raise OwlNestAuthError("auth", "empty auth headers")
        lowered = {k.lower() for k in headers}
        if "authorization" not in lowered:
            raise OwlNestAuthError(
                "auth", f"missing authorization header, only got: {sorted(lowered)}"
            )
        self._headers = dict(headers)
        self.method = method

    def names(self) -> list[str]:
        return sorted(k.lower() for k in self._headers)

    def as_dict(self) -> dict[str, str]:
        return dict(self._headers)

    def token_value(self) -> str:
        """只給 _scrub 用來把自己的值加進黑名單，不對外印。"""
        for key, value in self._headers.items():
            if key.lower() == "authorization":
                return value
        return ""

    def __repr__(self) -> str:  # 絕不吐值
        return f"<AuthHeaders method={self.method} names={self.names()}>"

    __str__ = __repr__


# --------------------------------------------------------------------------- #
# 只准 GET 的 session
# --------------------------------------------------------------------------- #
class _GetOnlySession(requests.Session):
    def request(self, method, url, *args, **kwargs):  # type: ignore[override]
        if str(method).upper() != "GET":
            raise OwlNestMethodError(
                "guard",
                f"non-GET request blocked: {str(method).upper()} {url} "
                "(this client is read-only by contract)",
            )
        return super().request(method, url, *args, **kwargs)


# --------------------------------------------------------------------------- #
# 授權取得
# --------------------------------------------------------------------------- #
def _bearer_headers(token_value: str) -> dict[str, str]:
    return {
        "authorization": f"Bearer {token_value}",
        "accept": "application/json, text/plain, */*",
        "x-requested-with": "XMLHttpRequest",
        "accept-language": "zh-TW,zh;q=0.9",
        "user-agent": USER_AGENT,
    }


def acquire_auth_browserless(state_path: pathlib.Path) -> AuthHeaders:
    """不開瀏覽器。把 state.json 的路徑交給 Playwright，從記憶體取 cookie 值。"""
    from playwright.sync_api import sync_playwright

    if not state_path.exists():
        raise OwlNestAuthError("auth.browserless", f"missing storage state file: {state_path}")

    with sync_playwright() as p:
        # 只交路徑，不自己開檔讀內容
        req = p.request.new_context(storage_state=str(state_path))
        try:
            state = req.storage_state()
        finally:
            req.dispose()

    token = ""
    for cookie in state.get("cookies", []) or []:
        if cookie.get("name") == TOKEN_COOKIE_NAME and OWLTING_HOST in str(cookie.get("domain", "")):
            token = str(cookie.get("value") or "")
            break
    if not token:
        raise OwlNestAuthError(
            "auth.browserless",
            f"cookie {TOKEN_COOKIE_NAME} not present in storage state for {OWLTING_HOST}",
        )
    return AuthHeaders(_bearer_headers(token), method="browserless-cookie")


def acquire_auth_browser(state_path: pathlib.Path, wait_ms: int = 8000) -> AuthHeaders:
    """開 headless chromium 進後台首頁，攔 SPA 自己發的請求抄 authorization。"""
    from playwright.sync_api import sync_playwright

    wanted = {"authorization", "accept", "x-requested-with", "accept-language"}
    grabbed: dict[str, str] = {}

    with sync_playwright() as p:
        browser = p.chromium.connect_over_cdp("http://127.0.0.1:9222")
        try:
            ctx_args: dict[str, Any] = {"viewport": {"width": 1440, "height": 900}}
            if state_path.exists():
                ctx_args["storage_state"] = str(state_path)
            ctx = browser.contexts[0]
            page = ctx.new_page()

            def grab(response) -> None:
                if "authorization" in grabbed:
                    return
                if response.request.resource_type not in {"xhr", "fetch"}:
                    return
                if f"/booking/v2/admin/hotels/{HOTEL_ID}" not in response.url:
                    return
                try:
                    for key, value in response.request.all_headers().items():
                        if key.lower() in wanted:
                            grabbed[key.lower()] = value
                except Exception:  # noqa: BLE001
                    pass

            page.on("response", grab)
            try:
                page.goto(ADMIN_URL, wait_until="networkidle", timeout=60000)
            except Exception as exc:  # noqa: BLE001
                raise OwlNestAuthError(
                    "auth.browser", f"could not open admin dashboard: {exc}"
                ) from exc
            page.wait_for_timeout(wait_ms)
        finally:
            pass  # local-node: keep connected ChromeAgent running
    if "authorization" not in grabbed:
        raise OwlNestAuthError(
            "auth.browser",
            "no authorization header intercepted from the admin SPA "
            f"(header names seen: {sorted(grabbed)})",
        )
    headers = dict(grabbed)
    headers.setdefault("user-agent", USER_AGENT)
    return AuthHeaders(headers, method="browser-intercept")


# --------------------------------------------------------------------------- #
# 客戶端
# --------------------------------------------------------------------------- #
class OwlNestClient:
    """唯讀客戶端。所有對外請求都經過 `_get`，`_get` 一定驗 body.status。"""

    def __init__(
        self,
        hotel_id: int = HOTEL_ID,
        state_path: pathlib.Path | str = DEFAULT_STATE_PATH,
        timeout: int = 60,
        auth: AuthHeaders | None = None,
        session: requests.Session | None = None,
        log: Callable[[str], None] | None = None,
    ) -> None:
        self.hotel_id = hotel_id
        self.state_path = pathlib.Path(state_path)
        self.timeout = timeout
        self.base = API_BASE.format(hotel_id=hotel_id)
        self._auth = auth
        self._session = session or _GetOnlySession()
        self._log = log or (lambda _msg: None)
        self.request_count = 0

    # -- context manager ---------------------------------------------------- #
    def __enter__(self) -> "OwlNestClient":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        try:
            self._session.close()
        except Exception:  # noqa: BLE001
            pass

    # -- 授權 --------------------------------------------------------------- #
    @property
    def auth(self) -> AuthHeaders:
        if self._auth is None:
            raise OwlNestAuthError("auth", "authenticate() has not been called yet")
        return self._auth

    def authenticate(self, prefer: str = "browserless") -> AuthHeaders:
        """取得授權並「實際打一發 GET」驗證確實可用（不是拿到就宣布成功）。"""
        order: Iterable[str]
        if prefer == "browser":
            order = ("browser", "browserless")
        else:
            order = ("browserless", "browser")

        failures: list[str] = []
        for mode in order:
            try:
                if mode == "browserless":
                    candidate = acquire_auth_browserless(self.state_path)
                else:
                    candidate = acquire_auth_browser(self.state_path)
            except OwlNestError as exc:
                failures.append(f"{mode}: {exc}")
                self._log(f"auth mode {mode} 取得失敗 -> {exc}")
                continue

            self._auth = candidate
            try:
                probe = self._get("/orders", {"limit": 1, "lang": "zh_tw"}, stage="auth.verify")
            except OwlNestAuthError as exc:
                failures.append(f"{mode}: {exc}")
                self._auth = None
                self._log(f"auth mode {mode} 驗證未過 -> {exc}")
                continue

            pagination = probe.get("pagination")
            if not isinstance(pagination, dict) or "total" not in pagination:
                self._auth = None
                raise OwlNestResponseError(
                    "auth.verify",
                    "probe GET /orders?limit=1 returned status=0 but no usable pagination "
                    f"object (top-level keys: {sorted(probe)})",
                )
            self._log(
                f"授權取得成功 method={candidate.method} 標頭名稱={candidate.names()} "
                f"（值未印出）probe total={pagination.get('total')}"
            )
            return candidate

        raise OwlNestAuthError(
            "auth",
            "all auth methods failed -> " + " | ".join(failures),
        )

    # -- 核心 GET ----------------------------------------------------------- #
    def _get(self, path: str, params: dict[str, Any], stage: str) -> dict[str, Any]:
        url = f"{self.base}{path}"
        headers = self.auth.as_dict()
        token = self.auth.token_value()

        def clean(text: str) -> str:
            out = _scrub(text)
            if token:
                out = out.replace(token, "[REDACTED]")
            return out

        try:
            response = self._session.get(
                url, params=params, headers=headers, timeout=self.timeout
            )
        except requests.RequestException as exc:
            raise OwlNestResponseError(
                stage, f"transport error on GET {path} params={params}: {clean(str(exc))}"
            ) from exc
        finally:
            self.request_count += 1

        if response.status_code in (401, 403):
            # 授權類：重試一萬次也不會變好，必須讓上層熔斷而不是當暫時性錯誤重打
            raise OwlNestAuthError(
                stage,
                f"GET {path} -> HTTP {response.status_code}（授權被拒，不可重試）; "
                f"body head={clean(response.text[:200])}",
            )
        if response.status_code != 200:
            raise OwlNestResponseError(
                stage,
                f"GET {path} params={params} -> HTTP {response.status_code} "
                f"(expected 200); body head={clean(response.text[:200])}",
            )

        try:
            payload = response.json()
        except ValueError as exc:
            raise OwlNestResponseError(
                stage,
                f"GET {path} params={params} -> HTTP 200 but body is not JSON; "
                f"content-type={response.headers.get('content-type')!r}; "
                f"body head={clean(response.text[:200])}",
            ) from exc

        if not isinstance(payload, dict):
            raise OwlNestResponseError(
                stage,
                f"GET {path} params={params} -> JSON is {type(payload).__name__}, expected object",
            )

        if "status" not in payload:
            raise OwlNestResponseError(
                stage,
                f"GET {path} params={params} -> JSON object without a 'status' field "
                f"(keys: {sorted(payload)}); refusing to trust HTTP 200 alone",
            )

        status = payload.get("status")
        if status == STATUS_UNAUTHENTICATED:
            raise OwlNestAuthError(
                stage,
                f"GET {path} -> HTTP 200 but body says status={status} "
                f"msg={clean(str(payload.get('msg')))!r}; the session token is not valid",
            )
        if status != STATUS_OK:
            raise OwlNestResponseError(
                stage,
                f"GET {path} params={params} -> HTTP 200 but body status={status!r} "
                f"(expected {STATUS_OK}) msg={clean(str(payload.get('msg')))!r}",
            )
        if "data" not in payload:
            raise OwlNestResponseError(
                stage,
                f"GET {path} params={params} -> status=0 but no 'data' field "
                f"(keys: {sorted(payload)})",
            )
        return payload

    # -- 訂單清單 ----------------------------------------------------------- #
    def fetch_orders_page(self, page: int, page_size: int) -> dict[str, Any]:
        payload = self._get(
            "/orders",
            {"page": page, "limit": page_size, "lang": "zh_tw"},
            stage="orders.page",
        )
        rows = payload.get("data")
        if not isinstance(rows, list):
            raise OwlNestResponseError(
                "orders.page",
                f"page={page}: data is {type(rows).__name__}, expected list",
            )
        pagination = payload.get("pagination")
        if not isinstance(pagination, dict):
            raise OwlNestResponseError(
                "orders.page",
                f"page={page}: pagination is {type(pagination).__name__}, expected object",
            )
        for key in ("total", "total_pages", "current_page"):
            if key not in pagination:
                raise OwlNestResponseError(
                    "orders.page",
                    f"page={page}: pagination missing {key!r} (keys: {sorted(pagination)})",
                )
        return payload

    def fetch_all_orders(self, page_size: int = 500, max_pages: int = 200) -> list[dict[str, Any]]:
        """翻完全部分頁，回傳完整訂單清單（含已取消單，不帶任何日期窗）。

        不帶 status 參數 —— 實測 status 是 fail-closed，打錯值會靜默回空清單。
        """
        if page_size < 1:
            raise OwlNestResponseError("orders.sweep", f"page_size must be >= 1, got {page_size}")

        rows: list[dict[str, Any]] = []
        seen: set[str] = set()
        page = 1
        expected_total: int | None = None
        expected_pages: int | None = None

        while True:
            if page > max_pages:
                raise OwlNestResponseError(
                    "orders.sweep",
                    f"pagination did not terminate within max_pages={max_pages}; "
                    f"collected {len(rows)} rows so far",
                )
            payload = self.fetch_orders_page(page, page_size)
            pagination = payload["pagination"]
            batch = payload["data"]

            total = int(pagination["total"])
            total_pages = int(pagination["total_pages"])
            current = int(pagination["current_page"])
            if current != page:
                raise OwlNestResponseError(
                    "orders.sweep",
                    f"asked for page={page} but server echoed current_page={current}",
                )
            if expected_total is None:
                expected_total, expected_pages = total, total_pages
            elif total != expected_total or total_pages != expected_pages:
                raise OwlNestResponseError(
                    "orders.sweep",
                    f"pagination shifted mid-sweep: page 1 said total={expected_total}/"
                    f"pages={expected_pages}, page {page} says total={total}/pages={total_pages}; "
                    "the result set changed underneath us, refusing to build a partial file",
                )

            for row in batch:
                if not isinstance(row, dict):
                    raise OwlNestResponseError(
                        "orders.sweep", f"page={page}: row is {type(row).__name__}, expected object"
                    )
                serial = str(row.get("order_serial") or "").strip()
                if not serial:
                    raise OwlNestResponseError(
                        "orders.sweep", f"page={page}: a row has no order_serial"
                    )
                if serial in seen:
                    raise OwlNestResponseError(
                        "orders.sweep",
                        f"page={page}: duplicate order_serial across pages -> {serial}",
                    )
                seen.add(serial)
                rows.append(row)

            self._log(f"  第 {page}/{total_pages} 頁：拿到 {len(batch)} 筆（累計 {len(rows)}/{total}）")
            if page >= total_pages:
                break
            if not batch:
                raise OwlNestResponseError(
                    "orders.sweep",
                    f"page={page} returned 0 rows but total_pages={total_pages} says there is more",
                )
            page += 1

        if expected_total is not None and len(rows) != expected_total:
            raise OwlNestResponseError(
                "orders.sweep",
                f"row count mismatch: collected {len(rows)} but pagination.total={expected_total}",
            )
        return rows

    # -- 單筆明細 ----------------------------------------------------------- #
    def fetch_order_detail(self, order_serial: str) -> dict[str, Any]:
        serial = str(order_serial).strip()
        if not serial:
            raise OwlNestResponseError("order.detail", "empty order_serial")
        payload = self._get(f"/orders/{serial}/detail", {"lang": "zh_tw"}, stage="order.detail")
        data = payload["data"]
        if not isinstance(data, dict):
            raise OwlNestResponseError(
                "order.detail", f"{serial}: data is {type(data).__name__}, expected object"
            )
        for key in ("info", "rooms", "summary"):
            if key not in data:
                raise OwlNestResponseError(
                    "order.detail",
                    f"{serial}: detail payload missing {key!r} (keys: {sorted(data)})",
                )
        got = str(data["info"].get("order_serial") or "")
        if got != serial:
            raise OwlNestResponseError(
                "order.detail",
                f"asked for {serial} but detail came back for {got!r}",
            )
        return data

    def fetch_order(self, order_serial: str) -> dict[str, Any]:
        serial = str(order_serial).strip()
        payload = self._get(f"/orders/{serial}", {"lang": "zh_tw"}, stage="order.get")
        data = payload["data"]
        if not isinstance(data, dict) or "order" not in data:
            raise OwlNestResponseError(
                "order.get", f"{serial}: data has no 'order' key (keys: {sorted(data) if isinstance(data, dict) else type(data).__name__})"
            )
        return data["order"]


# --------------------------------------------------------------------------- #
# 自檢（不印任何權杖值）
# --------------------------------------------------------------------------- #
def _self_check() -> int:
    import sys

    sys.stdout.reconfigure(encoding="utf-8")
    started = time.time()
    with OwlNestClient(log=print) as client:
        auth = client.authenticate()
        print("授權方式 =", auth.method)
        print("標頭名稱 =", auth.names(), "（值未印出）")
        print("AuthHeaders repr =", repr(auth))
        page = client.fetch_orders_page(1, 1)
        print("GET /orders?page=1&limit=1 pagination =", page["pagination"])
    print(f"耗時 {time.time() - started:.2f}s，共發出 {client.request_count} 次 GET")
    return 0


if __name__ == "__main__":
    raise SystemExit(_self_check())
