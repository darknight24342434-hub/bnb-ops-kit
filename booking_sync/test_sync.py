# -*- coding: utf-8 -*-
"""奧丁丁同步收集器的單元測試（標準庫 unittest，不引入 pytest）。

跑法：
    cd ./\\_工具\\odin_sync
    $env:PYTHONUTF8='1'; python -m unittest -v test_sync.py

全部用假資料，不連網、不碰 owlting.com、不讀 state.json。
"""
from __future__ import annotations

import json
import os
import pathlib
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import openpyxl  # noqa: E402

import sync_orders  # noqa: E402

from build_xlsx import (  # noqa: E402
    EPOCH_PLACEHOLDER_DATE,
    HEADERS,
    REQUIRED_HEADERS,
    UNMAPPED_PREFIX,
    UNVERIFIED_ZERO_HEADERS,
    BuildReport,
    BuildRowError,
    build_row,
    parse_building,
    verify_workbook,
    write_workbook,
)
from owlnest_client import (  # noqa: E402
    AuthHeaders,
    OwlNestAuthError,
    OwlNestClient,
    OwlNestMethodError,
    OwlNestResponseError,
    _GetOnlySession,
)

FAKE_TOKEN = "FAKE_TOKEN_VALUE_DO_NOT_LEAK_0123456789"
FAKE_AUTH = AuthHeaders({"authorization": f"Bearer {FAKE_TOKEN}"}, method="test")


# --------------------------------------------------------------------------- #
# 假的 HTTP 層
# --------------------------------------------------------------------------- #
class FakeResponse:
    def __init__(self, payload, status_code=200, content_type="application/json", text=None):
        self._payload = payload
        self.status_code = status_code
        self.headers = {"content-type": content_type}
        self.text = text if text is not None else json.dumps(payload, ensure_ascii=False)

    def json(self):
        if self._payload is _NOT_JSON:
            raise ValueError("no json")
        return self._payload


_NOT_JSON = object()


class FakeSession:
    """只實作 get()。記錄每一次呼叫，方便斷言分頁參數。"""

    def __init__(self, handler):
        self.handler = handler
        self.calls: list[tuple[str, dict]] = []

    def get(self, url, params=None, headers=None, timeout=None):
        self.calls.append((url, dict(params or {})))
        return self.handler(url, dict(params or {}))

    def close(self):
        pass


def make_client(handler) -> OwlNestClient:
    session = FakeSession(handler)
    client = OwlNestClient(auth=FAKE_AUTH, session=session)
    client.fake_session = session  # type: ignore[attr-defined]
    return client


def order_row(serial: str) -> dict:
    return {"order_serial": serial, "sdate": "2026-08-01", "edate": "2026-08-02"}


def paged_orders_handler(total_rows: int):
    """模擬真實分頁：limit 生效、per_page 被忽略、current_page 回聲。"""

    def handler(url, params):
        page = int(params.get("page", 1))
        limit = int(params.get("limit", 10))
        total_pages = max(1, -(-total_rows // limit))
        start = (page - 1) * limit
        rows = [order_row(f"OBE{i:017d}") for i in range(start, min(start + limit, total_rows))]
        return FakeResponse(
            {
                "status": 0,
                "data": rows,
                "pagination": {
                    "total": total_rows,
                    "count": len(rows),
                    "per_page": limit,
                    "total_pages": total_pages,
                    "current_page": page,
                },
            }
        )

    return handler


# --------------------------------------------------------------------------- #
# 1. 授權失效：HTTP 200 但 body 說 Unauthenticated
# --------------------------------------------------------------------------- #
class TestUnauthenticatedIsAFailure(unittest.TestCase):
    UNAUTH = {"status": 30003, "msg": "Unauthenticated."}

    def test_http_200_but_body_unauthenticated_raises(self):
        client = make_client(lambda url, params: FakeResponse(self.UNAUTH))
        with self.assertRaises(OwlNestAuthError) as ctx:
            client.fetch_orders_page(1, 500)
        message = str(ctx.exception)
        self.assertIn("30003", message)
        self.assertIn("HTTP 200", message)

    def test_unauthenticated_is_not_silently_treated_as_empty_list(self):
        """絕不能把未授權當成『今天沒有訂單』。"""
        client = make_client(lambda url, params: FakeResponse(self.UNAUTH))
        with self.assertRaises(OwlNestAuthError):
            client.fetch_all_orders(page_size=500)

    def test_detail_endpoint_also_checks_body_status(self):
        client = make_client(lambda url, params: FakeResponse(self.UNAUTH))
        with self.assertRaises(OwlNestAuthError):
            client.fetch_order_detail("OBE79310100026072502")

    def test_error_message_never_contains_the_token(self):
        client = make_client(lambda url, params: FakeResponse(self.UNAUTH))
        with self.assertRaises(OwlNestAuthError) as ctx:
            client.fetch_orders_page(1, 500)
        self.assertNotIn(FAKE_TOKEN, str(ctx.exception))
        self.assertNotIn(FAKE_TOKEN, repr(FAKE_AUTH))
        self.assertNotIn(FAKE_TOKEN, str(FAKE_AUTH))

    def test_status_zero_is_accepted(self):
        client = make_client(paged_orders_handler(3))
        payload = client.fetch_orders_page(1, 500)
        self.assertEqual(payload["pagination"]["total"], 3)

    def test_other_nonzero_status_raises_response_error(self):
        client = make_client(lambda url, params: FakeResponse({"status": 40001, "msg": "boom"}))
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_orders_page(1, 500)
        self.assertIn("40001", str(ctx.exception))

    def test_missing_status_field_raises(self):
        client = make_client(lambda url, params: FakeResponse({"data": [], "pagination": {}}))
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_orders_page(1, 500)
        self.assertIn("status", str(ctx.exception))

    def test_non_json_body_raises(self):
        client = make_client(
            lambda url, params: FakeResponse(_NOT_JSON, content_type="text/html", text="<html>")
        )
        with self.assertRaises(OwlNestResponseError):
            client.fetch_orders_page(1, 500)

    def test_non_200_http_raises(self):
        client = make_client(lambda url, params: FakeResponse({"status": 0, "data": []}, 503))
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_orders_page(1, 500)
        self.assertIn("503", str(ctx.exception))


# --------------------------------------------------------------------------- #
# 2. 分頁翻頁邏輯
# --------------------------------------------------------------------------- #
class TestPagination(unittest.TestCase):
    def test_sweeps_every_page_and_returns_all_rows(self):
        client = make_client(paged_orders_handler(907))
        rows = client.fetch_all_orders(page_size=500)
        self.assertEqual(len(rows), 907)
        self.assertEqual(len({r["order_serial"] for r in rows}), 907)
        pages = [params["page"] for _url, params in client.fake_session.calls]
        self.assertEqual(pages, [1, 2])

    def test_page_size_param_is_named_limit_not_per_page(self):
        client = make_client(paged_orders_handler(20))
        client.fetch_all_orders(page_size=7)
        _url, params = client.fake_session.calls[0]
        self.assertEqual(params["limit"], 7)
        self.assertNotIn("per_page", params)
        self.assertNotIn("page_size", params)

    def test_one_shot_when_limit_covers_everything(self):
        client = make_client(paged_orders_handler(907))
        rows = client.fetch_all_orders(page_size=1000)
        self.assertEqual(len(rows), 907)
        self.assertEqual(len(client.fake_session.calls), 1)

    def test_never_sends_a_status_filter(self):
        """status 是 fail-closed，打錯值會靜默回空清單，所以一律不帶。"""
        client = make_client(paged_orders_handler(30))
        client.fetch_all_orders(page_size=10)
        for _url, params in client.fake_session.calls:
            self.assertNotIn("status", params)
            self.assertNotIn("during_checkin_date", params)

    def test_odd_last_page(self):
        client = make_client(paged_orders_handler(25))
        rows = client.fetch_all_orders(page_size=10)
        self.assertEqual(len(rows), 25)
        self.assertEqual([p["page"] for _u, p in client.fake_session.calls], [1, 2, 3])

    def test_duplicate_serial_across_pages_raises(self):
        def handler(url, params):
            return FakeResponse(
                {
                    "status": 0,
                    "data": [order_row("SAME")],
                    "pagination": {"total": 2, "count": 1, "per_page": 1,
                                   "total_pages": 2, "current_page": int(params["page"])},
                }
            )

        client = make_client(handler)
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_all_orders(page_size=1)
        self.assertIn("duplicate", str(ctx.exception))

    def test_total_shifting_mid_sweep_raises(self):
        def handler(url, params):
            page = int(params["page"])
            total = 4 if page == 1 else 9
            return FakeResponse(
                {
                    "status": 0,
                    "data": [order_row(f"S{page}-{i}") for i in range(2)],
                    "pagination": {"total": total, "count": 2, "per_page": 2,
                                   "total_pages": 2, "current_page": page},
                }
            )

        client = make_client(handler)
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_all_orders(page_size=2)
        self.assertIn("shifted", str(ctx.exception))

    def test_row_count_mismatch_with_pagination_total_raises(self):
        def handler(url, params):
            return FakeResponse(
                {
                    "status": 0,
                    "data": [order_row("A")],
                    "pagination": {"total": 5, "count": 1, "per_page": 5,
                                   "total_pages": 1, "current_page": 1},
                }
            )

        client = make_client(handler)
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_all_orders(page_size=5)
        self.assertIn("mismatch", str(ctx.exception))

    def test_server_echoing_wrong_page_raises(self):
        def handler(url, params):
            return FakeResponse(
                {
                    "status": 0,
                    "data": [order_row("A")],
                    "pagination": {"total": 4, "count": 1, "per_page": 1,
                                   "total_pages": 4, "current_page": 1},
                }
            )

        client = make_client(handler)
        with self.assertRaises(OwlNestResponseError) as ctx:
            client.fetch_all_orders(page_size=1)
        self.assertIn("current_page", str(ctx.exception))


# --------------------------------------------------------------------------- #
# 3. 只准 GET
# --------------------------------------------------------------------------- #
class TestReadOnlyGuard(unittest.TestCase):
    def test_post_is_blocked(self):
        session = _GetOnlySession()
        for verb in ("post", "put", "delete", "patch"):
            with self.subTest(verb=verb):
                with self.assertRaises(OwlNestMethodError):
                    getattr(session, verb)("https://www.owlting.com/booking/v2/admin/hotels/1000/orders")

    def test_generic_request_with_non_get_is_blocked(self):
        session = _GetOnlySession()
        with self.assertRaises(OwlNestMethodError) as ctx:
            session.request("POST", "https://www.owlting.com/x")
        self.assertIn("read-only", str(ctx.exception))


# --------------------------------------------------------------------------- #
# 4. 館別解析
# --------------------------------------------------------------------------- #
class TestParseBuilding(unittest.TestCase):
    def test_the_case_the_boss_asked_about(self):
        self.assertEqual(parse_building("範例三館-範例風格三 大棟 *"), "範例三館")

    def test_with_night_count_suffix(self):
        for suffix in (" 1", " 2", " 4"):
            with self.subTest(suffix=suffix):
                self.assertEqual(
                    parse_building(f"範例三館-範例風格三 大棟 *{suffix}"), "範例三館"
                )

    def test_all_four_real_buildings(self):
        cases = {
            "範例三館-範例風格三 大棟 * 1": "範例三館",
            "範例四館-範例風格四 包棟 * 1": "範例四館",
            "範例二館-範例風格二 包棟 * 4": "範例二館",
            "範例一館-範例風格一 包棟 * 1": "範例一館",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(parse_building(raw), expected)

    def test_multi_room_takes_first_dash_only(self):
        raw = "範例一館-範例風格一 包棟 * 1, 範例三館-範例風格三 大棟 * 1"
        self.assertEqual(parse_building(raw), "範例一館")

    def test_null_cases(self):
        self.assertIsNone(parse_building(None))
        self.assertIsNone(parse_building(""))
        self.assertIsNone(parse_building("-開頭"))
        self.assertIsNone(parse_building("沒有連字號 派對屋 * 1"))

    def test_leading_whitespace_is_trimmed(self):
        self.assertEqual(parse_building("  前面有空白-房型 * 1"), "前面有空白")

    def test_only_ascii_hyphen_counts(self):
        """全形減號 U+FF0D 與 en dash U+2013 都不算 —— 會讓館別整批變 null。"""
        self.assertIsNone(parse_building("範例民宿\uff0d全形減號屋 * 1"))
        self.assertIsNone(parse_building("範例民宿\u2013EN DASH 屋 * 1"))


# --------------------------------------------------------------------------- #
# 5. 產出的 Excel 表頭與欄序
# --------------------------------------------------------------------------- #
EXPECTED_HEADERS = [
    "訂單編號", "訂購時間", "入住日期", "退房日期", "姓", "名", "客房類別",
    "專案金額", "客房收入", "館內消費", "代售商品", "額外項目", "其他",
    "加購項目", "折扣金額", "總金額", "已收", "未收", "退款",
    "自主取消手續費", "奧丁丁體驗費用", "訂單來源", "OTA 訂單編號",
    "顧客來源", "官網金流", "付款狀態",
]


def sample_detail(**overrides) -> dict:
    info = {
        "order_serial": "OBE79310100026072502",
        "order_created_at": "2026-07-25T22:31:52+08:00",
        "order_start_date": "2026-12-01",
        "order_end_date": "2026-12-02",
        "orderer_lastname": "\u8a31",
        "orderer_firstname": "\u5148",
        "order_source": "manual",
        "order_from": "line",
        "order_payment_name": "atm",
        "order_status": "not_finish",
        "order_ota_serial": None,
    }
    info.update(overrides.pop("info", {}))
    detail = {
        "info": info,
        "rooms": [
            {"room_name": "範例三館-範例風格三 大棟", "qty": 1, "total": 20000, "date": "2026-12-01"}
        ],
        "extras": [],
        "addons": [],
        "coupons": [],
        "owlting_experience": [],
        "summary": {
            "hotel": {"fee": 0, "refund_total": 0, "receivable_total": 20000,
                      "unpaid_total": 20000, "paid_total": 0},
            "purchasing_owlting_experience": {"receivable_total": 0, "unpaid_total": 0,
                                              "paid_total": 0},
        },
    }
    detail.update(overrides)
    return detail


class TestExcelHeaders(unittest.TestCase):
    def test_header_constant_is_exactly_the_report_order(self):
        self.assertEqual(HEADERS, EXPECTED_HEADERS)
        self.assertEqual(len(HEADERS), 26)

    def test_ota_header_has_one_ascii_space(self):
        header = HEADERS[22]
        self.assertEqual(header, "OTA 訂單編號")
        self.assertEqual([ord(c) for c in header[:4]], [0x4F, 0x54, 0x41, 0x20])
        self.assertNotIn("\u3000", header)

    def test_no_header_has_stray_whitespace(self):
        for header in HEADERS:
            with self.subTest(header=header):
                self.assertEqual(header, header.strip())

    def test_required_headers_are_the_backend_24(self):
        self.assertEqual(len(REQUIRED_HEADERS), 24)
        self.assertNotIn("訂單來源", REQUIRED_HEADERS)
        self.assertNotIn("顧客來源", REQUIRED_HEADERS)
        for header in REQUIRED_HEADERS:
            self.assertIn(header, HEADERS)

    def test_written_workbook_row1_matches_headers_in_order(self):
        rows = [build_row(sample_detail())]
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "t.xlsx"
            write_workbook(rows, path)
            workbook = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
            try:
                ws = workbook[workbook.sheetnames[0]]
                grid = list(ws.iter_rows(values_only=True))
            finally:
                workbook.close()
            self.assertEqual(list(grid[0]), EXPECTED_HEADERS)
            self.assertEqual(len(grid[0]), 26)
            self.assertEqual(grid[1][0], "OBE79310100026072502")
            self.assertEqual(grid[1][1], "2026-07-25 22:31:52")
            self.assertEqual(grid[1][2], "2026-12-01")
            self.assertEqual(grid[1][6], "範例三館-範例風格三 大棟 * 1")
            self.assertEqual(grid[1][7], 20000)
            self.assertIsNone(grid[1][22])
            self.assertEqual(grid[1][25], "待結清")
            verify_workbook(path, expected_rows=1)

    def test_verify_workbook_rejects_wrong_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "bad.xlsx"
            workbook = openpyxl.Workbook()
            ws = workbook.active
            ws.append(["OTA訂單編號"] + HEADERS[1:])  # 少了那個半形空白
            ws.append(["x"] * 26)
            workbook.save(str(path))
            workbook.close()
            with self.assertRaises(BuildRowError):
                verify_workbook(path, expected_rows=1)

    def test_zero_rows_is_refused(self):
        """只有表頭的檔會讓後端回 200 imported:0 —— 靜默失敗，必須擋在這裡。"""
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(BuildRowError):
                write_workbook([], pathlib.Path(tmp) / "empty.xlsx")


# --------------------------------------------------------------------------- #
# 6. 欄位轉換規則
# --------------------------------------------------------------------------- #
class TestBuildRow(unittest.TestCase):
    def test_row_has_all_26_keys(self):
        row = build_row(sample_detail())
        self.assertEqual(list(row.keys()), EXPECTED_HEADERS)

    def test_created_at_is_stripped_of_timezone(self):
        row = build_row(sample_detail())
        self.assertEqual(row["訂購時間"], "2026-07-25 22:31:52")

    def test_unexpected_created_at_format_raises(self):
        detail = sample_detail(info={"order_created_at": "2026-07-25T14:31:52+00:00"})
        with self.assertRaises(BuildRowError) as ctx:
            build_row(detail)
        self.assertIn("order_created_at", str(ctx.exception))

    def test_bad_checkin_date_format_raises(self):
        detail = sample_detail(info={"order_start_date": "2026/12/01"})
        with self.assertRaises(BuildRowError):
            build_row(detail)

    def test_empty_order_serial_raises_instead_of_being_dropped(self):
        detail = sample_detail(info={"order_serial": ""})
        with self.assertRaises(BuildRowError):
            build_row(detail)

    def test_multi_night_same_room_counts_nights(self):
        detail = sample_detail(
            rooms=[
                {"room_name": "範例三館-範例風格三 大棟", "qty": 1, "total": 20000},
                {"room_name": "範例三館-範例風格三 大棟", "qty": 1, "total": 22000},
            ],
            summary={
                "hotel": {"fee": 0, "refund_total": 0, "receivable_total": 42000,
                          "unpaid_total": 42000, "paid_total": 0},
                "purchasing_owlting_experience": {"receivable_total": 0},
            },
        )
        row = build_row(detail)
        self.assertEqual(row["客房類別"], "範例三館-範例風格三 大棟 * 2")
        self.assertEqual(row["專案金額"], 42000)

    def test_multi_room_type_joined_with_comma_space(self):
        detail = sample_detail(
            rooms=[
                {"room_name": "範例一館-範例風格一 包棟", "qty": 1, "total": 10000},
                {"room_name": "範例三館-範例風格三 大棟", "qty": 1, "total": 10000},
            ]
        )
        row = build_row(detail)
        self.assertEqual(
            row["客房類別"],
            "範例一館-範例風格一 包棟 * 1, 範例三館-範例風格三 大棟 * 1",
        )
        self.assertEqual(parse_building(row["客房類別"]), "範例一館")

    def test_extras_routed_by_category(self):
        detail = sample_detail(
            extras=[
                {"category": "room", "total": -2000},
                {"category": "hotel_self", "total": 2400},
                {"category": "others", "total": 680},
            ],
            summary={
                "hotel": {"fee": 0, "refund_total": 0, "receivable_total": 21080,
                          "unpaid_total": 21080, "paid_total": 0},
                "purchasing_owlting_experience": {"receivable_total": 0},
            },
        )
        row = build_row(detail)
        self.assertEqual(row["客房收入"], -2000)
        self.assertEqual(row["館內消費"], 2400)
        self.assertEqual(row["其他"], 680)

    def test_unknown_extra_category_is_reported_not_swallowed(self):
        report = BuildReport()
        build_row(sample_detail(extras=[{"category": "brand_new", "total": 999}]), report)
        self.assertIn("brand_new", report.unknown_extra_category)
        self.assertTrue(report.has_blockers())

    def test_project_amount_uses_rooms_total_not_room_total(self):
        """取消單的 detail.room_total 會被歸零，rooms[].total 才是對的。"""
        detail = sample_detail(
            rooms=[{"room_name": "範例二館-範例風格二 包棟", "qty": 1,
                    "total": 18000, "origin_total": 18000}],
            room_total=0,
        )
        self.assertEqual(build_row(detail)["專案金額"], 18000)

    def test_verified_mappings(self):
        cases = [
            ({"order_source": "booking_engine"}, "訂單來源", "官網訂單"),
            ({"order_source": "manual"}, "訂單來源", "手動訂單"),
            ({"order_from": ""}, "顧客來源", "---"),
            ({"order_from": "app"}, "顧客來源", "app"),
            ({"order_from": "line"}, "顧客來源", "Line"),
            ({"order_from": "phone"}, "顧客來源", "電話"),
            ({"order_payment_name": "atm"}, "官網金流", "ATM"),
            ({"order_payment_name": "linepay"}, "官網金流", "Line Pay"),
            ({"order_payment_name": "undefined"}, "官網金流", "---"),
            ({"order_payment_name": "paynow-creditcard3d"}, "官網金流", "信用卡"),
            ({"order_payment_name": "applepay"}, "官網金流", "Apple Pay"),
            ({"order_status": "not_finish"}, "付款狀態", "待結清"),
            ({"order_status": "unpaid"}, "付款狀態", "待付款"),
            ({"order_status": "cancel"}, "付款狀態", "已取消"),
            ({"order_status": "paid"}, "付款狀態", "已結清"),
            ({"order_status": "fail_pay"}, "付款狀態", "付款失敗"),
            ({"order_status": "deposit_expire"}, "付款狀態", "付訂逾期"),
        ]
        for override, header, expected in cases:
            with self.subTest(override=override):
                report = BuildReport()
                row = build_row(sample_detail(info=override), report)
                self.assertEqual(row[header], expected)
                self.assertEqual(report.inferred, {}, "已驗證的對照不該被記成推測")

    def test_unknown_code_becomes_a_gap_and_a_sentinel(self):
        report = BuildReport()
        row = build_row(sample_detail(info={"order_status": "brand_new_status"}), report)
        self.assertTrue(row["付款狀態"].startswith(UNMAPPED_PREFIX))
        self.assertIn(("付款狀態", "brand_new_status"), report.unmapped)
        self.assertTrue(report.has_blockers(), "不認得的代碼必須擋住上傳")

    def test_inferred_mapping_is_counted(self):
        report = BuildReport()
        build_row(sample_detail(info={"order_status": "deposit_unpaid"}), report)
        self.assertEqual(report.inferred.get(("付款狀態", "deposit_unpaid")), 1)

    def test_zero_columns_alert_when_candidate_is_nonzero(self):
        report = BuildReport()
        detail = sample_detail()
        detail["summary"]["hotel"]["fee"] = 500
        build_row(detail, report)
        self.assertIn("自主取消手續費", report.nonzero_unverified)
        self.assertTrue(report.has_blockers())

    def test_amount_reconcile_mismatch_is_recorded(self):
        report = BuildReport()
        detail = sample_detail()
        detail["summary"]["hotel"]["receivable_total"] = 999
        build_row(detail, report)
        self.assertEqual(len(report.amount_mismatch), 1)

    def test_clean_row_has_no_blockers(self):
        report = BuildReport()
        build_row(sample_detail(), report)
        self.assertFalse(report.has_blockers())
        self.assertEqual(report.amount_mismatch, [])
        self.assertEqual(report.no_room_items, [])
        self.assertEqual(report.epoch_date, [])

    def test_order_with_no_rooms_is_flagged(self):
        report = BuildReport()
        detail = sample_detail(rooms=[])
        detail["summary"]["hotel"]["receivable_total"] = 0
        detail["summary"]["hotel"]["unpaid_total"] = 0
        row = build_row(detail, report)
        self.assertEqual(row["客房類別"], "")
        self.assertEqual(report.no_room_items, ["OBE79310100026072502"])


# --------------------------------------------------------------------------- #
# 修正 1：order_source='ota' 要寫「實際的 OTA 平台名稱」
#   真值（驗收人查證 2026-07-26）：D1 bookings.source 只出現過
#   手動訂單 467 / 官網訂單 247 / Booking.com 67 / Agoda 4
# --------------------------------------------------------------------------- #
class TestOtaOrderSource(unittest.TestCase):
    def test_ota_writes_the_platform_full_name_not_a_sentinel(self):
        report = BuildReport()
        row = build_row(
            sample_detail(
                info={
                    "order_source": "ota",
                    "order_ota_name": "BOC",
                    "order_ota_full_name": "Booking.com",
                    "order_ota_serial": "6301440168",
                }
            ),
            report,
        )
        self.assertEqual(row["訂單來源"], "Booking.com")
        self.assertNotIn(UNMAPPED_PREFIX, row["訂單來源"])
        self.assertEqual(report.unmapped, {})
        self.assertFalse(report.has_blockers())

    def test_the_two_channel_verified_orders(self):
        """實打通道拿到的兩筆 ota 單，逐筆對到 D1 的 source / ota_order_no。"""
        cases = [
            ("OBE68070100026032402", "AGO", "Agoda", "1711302962"),
            ("OBE06200100026042301", "BOC", "Booking.com", "6301440168"),
        ]
        for serial, short, full, ota_serial in cases:
            with self.subTest(serial=serial):
                report = BuildReport()
                row = build_row(
                    sample_detail(
                        info={
                            "order_serial": serial,
                            "order_source": "ota",
                            "order_ota_name": short,
                            "order_ota_full_name": full,
                            "order_ota_serial": ota_serial,
                        }
                    ),
                    report,
                )
                self.assertEqual(row["訂單來源"], full)
                self.assertEqual(row["OTA 訂單編號"], ota_serial)
                self.assertFalse(report.has_blockers())

    def test_ota_platform_names_are_counted_for_the_report(self):
        report = BuildReport()
        for full in ("Booking.com", "Booking.com", "Agoda"):
            build_row(
                sample_detail(info={"order_source": "ota", "order_ota_full_name": full}), report
            )
        self.assertEqual(report.ota_source_names, {"Booking.com": 2, "Agoda": 1})

    def test_ota_with_blank_full_name_is_still_a_blocking_gap(self):
        """只有真的缺 order_ota_full_name 才算缺口 —— 那時仍寫哨兵、仍擋上傳。"""
        for blank in (None, "", "   "):
            with self.subTest(blank=blank):
                report = BuildReport()
                row = build_row(
                    sample_detail(
                        info={"order_source": "ota", "order_ota_full_name": blank}
                    ),
                    report,
                )
                self.assertTrue(row["訂單來源"].startswith(UNMAPPED_PREFIX))
                self.assertTrue(report.has_blockers())

    def test_non_ota_sources_are_unaffected(self):
        for code, expected in (("manual", "手動訂單"), ("booking_engine", "官網訂單")):
            with self.subTest(code=code):
                report = BuildReport()
                row = build_row(
                    sample_detail(
                        info={"order_source": code, "order_ota_full_name": "Booking.com"}
                    ),
                    report,
                )
                self.assertEqual(row["訂單來源"], expected)

    def test_unknown_source_code_still_becomes_a_gap(self):
        report = BuildReport()
        row = build_row(sample_detail(info={"order_source": "brand_new_channel"}), report)
        self.assertTrue(row["訂單來源"].startswith(UNMAPPED_PREFIX))
        self.assertTrue(report.has_blockers())


# --------------------------------------------------------------------------- #
# 修正 2：extras 的 hotel_addons 金額要進「額外項目」，不得無聲丟棄
#   真值：D1 bookings.extra_item 與被丟掉的金額六筆逐筆相同
# --------------------------------------------------------------------------- #
def detail_with_extras(serial: str, extras: list[dict], receivable: float) -> dict:
    detail = sample_detail(info={"order_serial": serial}, extras=extras)
    detail["summary"]["hotel"]["receivable_total"] = receivable
    detail["summary"]["hotel"]["unpaid_total"] = receivable
    return detail


class TestHotelAddonsExtras(unittest.TestCase):
    def test_hotel_addons_goes_to_extra_item_column(self):
        report = BuildReport()
        row = build_row(
            detail_with_extras("OBE1", [{"category": "hotel_addons", "total": 2400}], 22400),
            report,
        )
        self.assertEqual(row["額外項目"], 2400)
        self.assertEqual(report.unknown_extra_category, {})
        self.assertFalse(report.has_blockers())

    def test_extra_item_is_no_longer_a_hardcoded_zero(self):
        self.assertNotIn("額外項目", UNVERIFIED_ZERO_HEADERS)

    def test_the_six_orders_whose_money_was_being_dropped(self):
        """六筆真值：D1 extra_item 應等於本欄算出來的金額。"""
        cases = [
            ("OBE21230100025070104", [2000, 2300], 4300),   # 兩筆 hotel_addons 相加
            ("OBE82850100026011001", [240], 240),
            ("OBE81030100025050902", [3000], 3000),
            ("OBE54980100025050903", [2900], 2900),
            ("OBE52720100025031901", [4200], 4200),
            ("OBE85110100025060701", [-3600], -3600),        # 負數也要進，不能當 0
        ]
        for serial, amounts, expected in cases:
            with self.subTest(serial=serial):
                report = BuildReport()
                extras = [{"category": "hotel_addons", "total": a} for a in amounts]
                row = build_row(detail_with_extras(serial, extras, 20000 + expected), report)
                self.assertEqual(row["額外項目"], expected)
                self.assertEqual(report.unknown_extra_category, {})
                self.assertEqual(report.amount_mismatch, [])

    def test_mixed_categories_each_land_in_their_own_column(self):
        report = BuildReport()
        row = build_row(
            detail_with_extras(
                "OBE2",
                [
                    {"category": "room", "total": -2000},
                    {"category": "hotel_self", "total": 2400},
                    {"category": "others", "total": 680},
                    {"category": "hotel_addons", "total": 4300},
                ],
                25380,
            ),
            report,
        )
        self.assertEqual(row["客房收入"], -2000)
        self.assertEqual(row["館內消費"], 2400)
        self.assertEqual(row["其他"], 680)
        self.assertEqual(row["額外項目"], 4300)
        self.assertEqual(report.amount_mismatch, [])

    def test_reconcile_no_longer_breaks_when_hotel_addons_present(self):
        """修正前這種單一定會進『總金額對帳不符』，因為 4300 被丟掉。"""
        report = BuildReport()
        build_row(
            detail_with_extras(
                "OBE21230100025070104",
                [{"category": "hotel_addons", "total": 2000},
                 {"category": "hotel_addons", "total": 2300}],
                24300,
            ),
            report,
        )
        self.assertEqual(report.amount_mismatch, [])

    def test_a_genuinely_new_category_still_blocks(self):
        report = BuildReport()
        build_row(detail_with_extras("OBE3", [{"category": "brand_new", "total": 999}], 20000),
                  report)
        self.assertIn("brand_new", report.unknown_extra_category)
        self.assertTrue(report.has_blockers())


# --------------------------------------------------------------------------- #
# 修正 5：1970-01-01 佔位日 → 留空（不是寫 epoch）
# --------------------------------------------------------------------------- #
class TestEpochDatesAreBlanked(unittest.TestCase):
    def test_both_dates_epoch_become_blank(self):
        report = BuildReport()
        row = build_row(
            sample_detail(info={"order_start_date": EPOCH_PLACEHOLDER_DATE,
                                "order_end_date": EPOCH_PLACEHOLDER_DATE}),
            report,
        )
        self.assertEqual(row["入住日期"], "")
        self.assertEqual(row["退房日期"], "")
        self.assertEqual(len(report.epoch_date), 1)
        self.assertIn("已改留空", report.epoch_date[0])

    def test_only_checkout_epoch_blanks_only_checkout(self):
        report = BuildReport()
        row = build_row(
            sample_detail(info={"order_end_date": EPOCH_PLACEHOLDER_DATE}), report
        )
        self.assertEqual(row["入住日期"], "2026-12-01")
        self.assertEqual(row["退房日期"], "")
        self.assertEqual(len(report.epoch_date), 1)

    def test_normal_dates_are_untouched_and_unflagged(self):
        report = BuildReport()
        row = build_row(sample_detail(), report)
        self.assertEqual(row["入住日期"], "2026-12-01")
        self.assertEqual(row["退房日期"], "2026-12-02")
        self.assertEqual(report.epoch_date, [])

    def test_epoch_is_not_a_blocker(self):
        """留空是修好了，不是缺口 —— 不該連帶把整份檔案打進隔離區。"""
        report = BuildReport()
        build_row(
            sample_detail(info={"order_start_date": EPOCH_PLACEHOLDER_DATE,
                                "order_end_date": EPOCH_PLACEHOLDER_DATE}),
            report,
        )
        self.assertFalse(report.has_blockers())

    def test_written_cell_is_a_real_blank_not_the_string_1970(self):
        rows = [
            build_row(
                sample_detail(info={"order_start_date": EPOCH_PLACEHOLDER_DATE,
                                    "order_end_date": EPOCH_PLACEHOLDER_DATE})
            )
        ]
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "epoch.xlsx"
            write_workbook(rows, path)
            workbook = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
            try:
                grid = list(workbook[workbook.sheetnames[0]].iter_rows(values_only=True))
            finally:
                workbook.close()
            self.assertIsNone(grid[1][2])   # 入住日期
            self.assertIsNone(grid[1][3])   # 退房日期
            flat = [c for c in grid[1] if c is not None]
            self.assertNotIn(EPOCH_PLACEHOLDER_DATE, [str(c) for c in flat])
            verify_workbook(path, expected_rows=1)


# --------------------------------------------------------------------------- #
# 修正 4：權杖中途失效 = 熔斷（第一次遇到就中止整批，不重試）
# --------------------------------------------------------------------------- #
class CountingClient:
    """假的明細客戶端。第 die_after 發之後，每一發都回授權失效。"""

    def __init__(self, counter, die_after: int | None, transient_serials=()):
        self.counter = counter
        self.die_after = die_after
        self.transient_serials = set(transient_serials)

    def fetch_order_detail(self, serial: str) -> dict:
        with self.counter["lock"]:
            self.counter["requests"] += 1
            self.counter["per_serial"][serial] = self.counter["per_serial"].get(serial, 0) + 1
            n = self.counter["requests"]
        if self.die_after is not None and n > self.die_after:
            raise OwlNestAuthError(
                "order.detail",
                "GET /orders/x/detail -> HTTP 200 but body says status=30003 "
                "msg='Unauthenticated.'",
            )
        if serial in self.transient_serials:
            raise OwlNestResponseError("order.detail", "transport error: connection reset")
        return sample_detail(info={"order_serial": serial})

    def close(self):
        pass


def run_fetch_details(serials, die_after=None, transient_serials=(), workers=6):
    counter = {"requests": 0, "per_serial": {}, "lock": threading.Lock()}
    factory = lambda _auth: CountingClient(counter, die_after, transient_serials)  # noqa: E731
    started = time.time()
    error = None
    details = None
    try:
        details, _ = sync_orders.fetch_details(FAKE_AUTH, serials, workers, client_factory=factory)
    except sync_orders.SyncError as exc:
        error = exc
    return counter, error, details, time.time() - started


class TestAuthCircuitBreaker(unittest.TestCase):
    SERIALS = [f"OBE{i:017d}" for i in range(907)]

    def test_expired_token_midway_aborts_immediately(self):
        counter, error, _details, elapsed = run_fetch_details(self.SERIALS, die_after=50)
        self.assertIsNotNone(error, "權杖失效必須讓整批失敗，不能靜默產出殘缺檔")
        self.assertEqual(error.stage, "detail.auth")
        self.assertIn("立即中止", str(error))
        # 907 筆 x 3 次重試 = 2,721 發無效請求（修正前的行為）。熔斷後應該遠低於此。
        self.assertLess(counter["requests"], 100,
                        f"熔斷後仍送出 {counter['requests']} 發請求")
        self.assertLess(elapsed, 5.0, "熔斷不該有任何退避等待")

    def test_no_serial_is_retried_after_the_breaker_trips(self):
        counter, error, _d, _e = run_fetch_details(self.SERIALS, die_after=50)
        self.assertIsNotNone(error)
        worst = max(counter["per_serial"].values())
        self.assertEqual(worst, 1, "授權錯誤不得重試，每筆最多只該被打一次")

    def test_request_volume_versus_the_no_breaker_baseline(self):
        """對照組：不熔斷的話 907 筆會打 2,721 發（每筆 3 次）。"""
        counter, error, _d, _e = run_fetch_details(self.SERIALS, die_after=50)
        no_breaker_baseline = len(self.SERIALS) * sync_orders.DETAIL_MAX_ATTEMPTS
        self.assertEqual(no_breaker_baseline, 2721)
        self.assertLess(counter["requests"] / no_breaker_baseline, 0.05,
                        "請求數沒有大幅下降")
        self.assertIsNotNone(error)

    def test_token_dead_from_the_very_first_request(self):
        counter, error, _d, _e = run_fetch_details(self.SERIALS, die_after=0)
        self.assertIsNotNone(error)
        self.assertEqual(error.stage, "detail.auth")
        self.assertLessEqual(counter["requests"], 12, "一開始就失效應該幾乎不送請求")

    def test_transient_errors_are_still_retried_three_times(self):
        """非授權的暫時性錯誤維持原本重試，不要被熔斷改壞。"""
        serials = [f"OBE{i:017d}" for i in range(5)]
        counter, error, _d, _e = run_fetch_details(
            serials, die_after=None, transient_serials={serials[2]}, workers=2
        )
        self.assertIsNotNone(error)
        self.assertEqual(error.stage, "detail")
        self.assertEqual(counter["per_serial"][serials[2]], sync_orders.DETAIL_MAX_ATTEMPTS)

    def test_happy_path_still_fetches_everything_once(self):
        serials = [f"OBE{i:017d}" for i in range(20)]
        counter, error, details, _e = run_fetch_details(serials, workers=4)
        self.assertIsNone(error)
        self.assertEqual(len(details), 20)
        self.assertEqual(counter["requests"], 20)

    def test_http_401_is_classified_as_an_auth_error(self):
        """401/403 也要走熔斷，不能被當成可重試的暫時性錯誤。"""
        for code in (401, 403):
            with self.subTest(code=code):
                client = make_client(
                    lambda url, params, c=code: FakeResponse({"status": 0, "data": {}}, c)
                )
                with self.assertRaises(OwlNestAuthError):
                    client.fetch_orders_page(1, 500)


# --------------------------------------------------------------------------- #
# 修正 3：帶缺陷的檔案要進隔離區，out/ 只放乾淨檔
# --------------------------------------------------------------------------- #
class FakeSyncClient:
    """給 sync_orders._run 用的假客戶端（不連網）。"""

    def __init__(self, serials, log=None, **_kwargs):
        self._serials = serials
        self.closed = False

    def authenticate(self, prefer="browserless"):
        return FAKE_AUTH

    def fetch_all_orders(self, page_size=500):
        return [{"order_serial": s} for s in self._serials]

    def close(self):
        self.closed = True


class RunHarness:
    """把 sync_orders 的網路層換成假的，跑一次完整 main()。"""

    def __init__(self, details_by_serial: dict):
        self.details = details_by_serial
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.out_dir = root / "out"
        self.quarantine_dir = root / "quarantine"
        self.evidence_dir = root / "evidence"
        self.lock_path = root / "run.lock"

    def __enter__(self):
        serials = list(self.details)
        self._orig = {
            "OwlNestClient": sync_orders.OwlNestClient,
            "fetch_details": sync_orders.fetch_details,
            "EVIDENCE_DIR": sync_orders.EVIDENCE_DIR,
            "LOCK_PATH": sync_orders.LOCK_PATH,
        }
        sync_orders.OwlNestClient = lambda **kw: FakeSyncClient(serials, **kw)
        sync_orders.fetch_details = lambda auth, ser, workers, **kw: (
            {s: self.details[s] for s in ser}, 0
        )
        sync_orders.EVIDENCE_DIR = self.evidence_dir
        sync_orders.LOCK_PATH = self.lock_path
        return self

    def __exit__(self, *exc):
        for name, value in self._orig.items():
            setattr(sync_orders, name, value)
        self.tmp.cleanup()

    def run(self, extra_argv=()):
        argv = [
            "--out-dir", str(self.out_dir),
            "--quarantine-dir", str(self.quarantine_dir),
            *extra_argv,
        ]
        return sync_orders.main(argv)

    def out_files(self):
        return sorted(p.name for p in self.out_dir.glob("*.xlsx")) if self.out_dir.exists() else []

    def quarantine_files(self):
        if not self.quarantine_dir.exists():
            return []
        return sorted(p.name for p in self.quarantine_dir.glob("*.xlsx"))


CLEAN_DETAILS = {
    "OBE00000000000000001": sample_detail(info={"order_serial": "OBE00000000000000001"}),
    "OBE00000000000000002": sample_detail(
        info={"order_serial": "OBE00000000000000002", "order_source": "ota",
              "order_ota_full_name": "Agoda", "order_ota_serial": "1711302962"}
    ),
}
DIRTY_DETAILS = {
    "OBE00000000000000001": sample_detail(info={"order_serial": "OBE00000000000000001"}),
    "OBE00000000000000009": sample_detail(
        info={"order_serial": "OBE00000000000000009", "order_status": "brand_new_status"}
    ),
}


class TestQuarantine(unittest.TestCase):
    def test_clean_run_writes_into_out_and_leaves_quarantine_empty(self):
        with RunHarness(CLEAN_DETAILS) as harness:
            self.assertEqual(harness.run(), 0)
            self.assertEqual(len(harness.out_files()), 1)
            self.assertEqual(harness.quarantine_files(), [])
            self.assertNotIn("BLOCKED", harness.out_files()[0])

    def test_blocked_run_writes_into_quarantine_and_never_into_out(self):
        with RunHarness(DIRTY_DETAILS) as harness:
            self.assertEqual(harness.run(), 0)
            self.assertEqual(harness.out_files(), [],
                             "帶缺陷的檔案絕不能躺在 out/ 讓人誤上傳")
            quarantined = harness.quarantine_files()
            self.assertEqual(len(quarantined), 1)
            self.assertIn(".BLOCKED.", quarantined[0])

    def test_blocked_file_is_still_a_readable_xlsx_for_diagnosis(self):
        with RunHarness(DIRTY_DETAILS) as harness:
            harness.run()
            path = next(harness.quarantine_dir.glob("*.xlsx"))
            workbook = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
            try:
                grid = list(workbook[workbook.sheetnames[0]].iter_rows(values_only=True))
            finally:
                workbook.close()
            self.assertEqual(list(grid[0]), EXPECTED_HEADERS)
            sentinels = [r for r in grid[1:] if any(
                isinstance(c, str) and c.startswith(UNMAPPED_PREFIX) for c in r)]
            self.assertEqual(len(sentinels), 1)

    def test_upload_on_a_blocked_run_is_refused(self):
        with RunHarness(DIRTY_DETAILS) as harness:
            with self.assertRaises(sync_orders.SyncError) as ctx:
                harness.run(["--upload"])
            self.assertEqual(ctx.exception.stage, "upload")
            self.assertIn("拒絕上傳", str(ctx.exception))
            self.assertEqual(harness.out_files(), [])

    def test_gap_report_records_the_quarantine_path(self):
        with RunHarness(DIRTY_DETAILS) as harness:
            harness.run()
            gap = json.loads(
                next(harness.evidence_dir.glob("sync_gaps_*.json")).read_text(encoding="utf-8")
            )
            self.assertTrue(gap["quarantined"])
            self.assertIn(".BLOCKED.", gap["xlsx"])


# --------------------------------------------------------------------------- #
# 修正 6：執行鎖（鎖齡 30 分鐘，作法同 odin_daily.py）
# --------------------------------------------------------------------------- #
class TestRunLock(unittest.TestCase):
    def test_lock_age_is_thirty_minutes(self):
        self.assertEqual(sync_orders.LOCK_MAX_AGE_SEC, 30 * 60)

    def test_second_run_is_blocked_while_the_lock_is_fresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = pathlib.Path(tmp) / "run.lock"
            self.assertTrue(sync_orders.acquire_lock(lock))
            self.assertTrue(lock.exists())
            self.assertFalse(sync_orders.acquire_lock(lock), "鎖還新時第二輪必須被擋下")

    def test_stale_lock_is_taken_over(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = pathlib.Path(tmp) / "run.lock"
            lock.write_text("stale", encoding="utf-8")
            old = time.time() - (31 * 60)
            os.utime(lock, (old, old))
            self.assertTrue(sync_orders.acquire_lock(lock), "超過鎖齡的殘鎖應被接管")

    def test_release_lock_removes_the_file_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = pathlib.Path(tmp) / "run.lock"
            sync_orders.acquire_lock(lock)
            sync_orders.release_lock(lock)
            self.assertFalse(lock.exists())
            sync_orders.release_lock(lock)  # 再呼叫一次不該爆

    def test_main_skips_the_whole_run_when_the_lock_is_held(self):
        with RunHarness(CLEAN_DETAILS) as harness:
            harness.lock_path.parent.mkdir(parents=True, exist_ok=True)
            harness.lock_path.write_text("held by another run", encoding="utf-8")
            self.assertEqual(harness.run(), 0)
            self.assertEqual(harness.out_files(), [], "拿不到鎖就完全不該產檔")
            self.assertTrue(harness.lock_path.exists(), "別人的鎖不可以被我刪掉")

    def test_main_takes_and_releases_the_lock_on_a_normal_run(self):
        with RunHarness(CLEAN_DETAILS) as harness:
            self.assertEqual(harness.run(), 0)
            self.assertFalse(harness.lock_path.exists(), "跑完必須把鎖還回去")
            self.assertEqual(len(harness.out_files()), 1)

    def test_lock_is_released_even_when_the_run_blows_up(self):
        with RunHarness(DIRTY_DETAILS) as harness:
            with self.assertRaises(sync_orders.SyncError):
                harness.run(["--upload"])
            self.assertFalse(harness.lock_path.exists(), "例外路徑也必須解鎖")


if __name__ == "__main__":
    unittest.main(verbosity=2)
