# -*- coding: utf-8 -*-
"""把奧丁丁通道拿到的訂單明細，轉成後端 /admin/import-bookings 吃得下的 Excel。

表頭與欄序逐字照抄現行報表（26 欄，其中 24 欄是後端 REQUIRED_HEADERS）。
後端用「表頭文字當 key」取值，但表頭字面必須位元組級一致：
  - 'OTA 訂單編號' 的 OTA 與『訂』之間是一個半形空白 U+0020
  - 表頭不得有前後空白、不得留空白首列

轉換規則的來源全部是實測對照（見 MAPPINGS 內的 provenance 標記）：
  verified = 已用真實訂單對照過報表值
  inferred = 殘差推論，尚未有真值對照
不認得的代碼一律記成 gap 並寫入哨兵字串，絕不靜默塞空值或猜一個。
"""
from __future__ import annotations

import pathlib
import re
from dataclasses import dataclass, field
from typing import Any

import openpyxl

# --------------------------------------------------------------------------- #
# 表頭（順序 = 現行報表原序）
# --------------------------------------------------------------------------- #
HEADERS: list[str] = [
    "訂單編號",
    "訂購時間",
    "入住日期",
    "退房日期",
    "姓",
    "名",
    "客房類別",
    "專案金額",
    "客房收入",
    "館內消費",
    "代售商品",
    "額外項目",
    "其他",
    "加購項目",
    "折扣金額",
    "總金額",
    "已收",
    "未收",
    "退款",
    "自主取消手續費",
    "奧丁丁體驗費用",
    "訂單來源",
    "OTA 訂單編號",
    "顧客來源",
    "官網金流",
    "付款狀態",
]

# 後端 bookings.ts REQUIRED_HEADERS（24 個；訂單來源與顧客來源不在其中）
REQUIRED_HEADERS: list[str] = [h for h in HEADERS if h not in ("訂單來源", "顧客來源")]

MONEY_HEADERS: list[str] = [
    "專案金額", "客房收入", "館內消費", "代售商品", "額外項目", "其他",
    "加購項目", "折扣金額", "總金額", "已收", "未收", "退款",
    "自主取消手續費", "奧丁丁體驗費用",
]

SHEET_TITLE = "Worksheet"
UNMAPPED_PREFIX = "<<UNMAPPED:"

# --------------------------------------------------------------------------- #
# 代碼 → 報表中文標籤 對照表
# --------------------------------------------------------------------------- #
# value = (報表字面值, provenance)
ORDER_SOURCE_MAP: dict[str, tuple[str, str]] = {
    "booking_engine": ("官網訂單", "verified"),
    "manual": ("手動訂單", "verified"),
    # 'ota' 不走這張靜態表 —— 它不是一個固定中文標籤，而是「實際的 OTA 平台名稱」。
    # 真值（驗收人查證，2026-07-26）：
    #   D1 bookings.source 歷史值只有四種：手動訂單 467 / 官網訂單 247 /
    #   Booking.com 67 / Agoda 4  —— 後兩者就是平台全名，不是「OTA」這種通稱。
    #   OBE68070100026032402: order_source=ota, order_ota_full_name='Agoda'
    #   OBE06200100026042301: order_source=ota, order_ota_full_name='Booking.com'
    #   兩筆的 order_ota_serial 與 D1 bookings.ota_order_no 逐字相同。
    # 因此 order_source=='ota' 時，訂單來源欄 = info.order_ota_full_name（見 _order_source）。
}

# order_source=='ota' 時改讀這個欄位當「訂單來源」的字面值
OTA_SOURCE_CODE = "ota"
OTA_FULL_NAME_KEY = "order_ota_full_name"

ORDER_FROM_MAP: dict[str, tuple[str, str]] = {
    "": ("---", "verified"),
    "app": ("app", "verified"),
    "line": ("Line", "verified"),
    "phone": ("電話", "verified"),
    # D1 歷史值 Instagram 5 筆（驗收人 2026-07-26 唯讀 SELECT 親查）
    "ig": ("Instagram", "verified"),
    "official_site": ("官網", "inferred"),
    "on_site": ("現場", "inferred"),
}

PAYMENT_NAME_MAP: dict[str, tuple[str, str]] = {
    "": ("---", "verified"),
    "undefined": ("---", "verified"),
    "atm": ("ATM", "verified"),
    "linepay": ("Line Pay", "verified"),
    "paynow-creditcard3d": ("信用卡", "verified"),
    "applepay": ("Apple Pay", "verified"),
    # 以下四個代碼在對照過的報表視窗內沒出現過，無真值可比對
    "cash": ("現金", "inferred"),
    # D1 歷史值 Hotel ATM 82 筆（同上親查）
    "atm-hotel": ("Hotel ATM", "verified"),
    "ota": ("OTA", "inferred"),
    # D1 歷史值 國旅卡 1 筆，數量與通道端 1:1（同上親查）
    "taiwan-travel": ("國旅卡", "verified"),
}

PAYMENT_STATUS_MAP: dict[str, tuple[str, str]] = {
    "not_finish": ("待結清", "verified"),
    "unpaid": ("待付款", "verified"),
    "cancel": ("已取消", "verified"),
    "paid": ("已結清", "verified"),
    "fail_pay": ("付款失敗", "verified"),
    "deposit_expire": ("付訂逾期", "verified"),
    # 以下兩個代碼在對照過的報表視窗內沒出現過，無真值可比對
    "deposit_unpaid": ("待付訂金", "inferred"),
    # D1 歷史值用的是「部份」不是「部分」（1 筆，2026-07-26 唯讀 SELECT 親查）。
    # 兩者語意相同，但館別／來源這類欄位下游是逐字比對，寫錯字就是新舊管線對不上。
    "partial_refund": ("部份退款", "verified"),
}

MAPPINGS: dict[str, dict[str, tuple[str, str]]] = {
    "訂單來源": ORDER_SOURCE_MAP,
    "顧客來源": ORDER_FROM_MAP,
    "官網金流": PAYMENT_NAME_MAP,
    "付款狀態": PAYMENT_STATUS_MAP,
}

# extras 的分類 → 報表欄位（實測 category 值）
EXTRA_CATEGORY_TO_HEADER: dict[str, str] = {
    "room": "客房收入",
    "hotel_self": "館內消費",
    "others": "其他",
    # hotel_addons → 額外項目。真值（驗收人查證，2026-07-26）：
    # D1 bookings.extra_item 的歷史值與「被丟掉的 hotel_addons 金額」六筆逐筆相同：
    #   OBE21230100025070104=4300（2000+2300）  OBE82850100026011001=240
    #   OBE81030100025050902=3000  OBE54980100025050903=2900
    #   OBE52720100025031901=4200  OBE85110100025060701=-3600
    "hotel_addons": "額外項目",
}

# addons[].type：hotel-goods 已對照 98 列報表確認計入「加購項目」。
# hotel-experience 出現過（5 張單）但金額全為 0，無法證明它該進「加購項目」
# 還是「奧丁丁體驗費用」—— 金額一旦非 0 就報警，不要靜默算進某一欄。
VERIFIED_ADDON_TYPES = {"hotel-goods"}

# 這三欄在整份現行報表（98 列）全為 0，通道候選欄位也全為 0，
# 沒有真值可對照 —— 先寫 0，但候選欄位一出現非 0 就報警，不靜默寫錯數字。
# 「額外項目」已於 2026-07-26 對到真值（extras.hotel_addons），不再屬於此類。
UNVERIFIED_ZERO_HEADERS = ("代售商品", "自主取消手續費", "奧丁丁體驗費用")

CREATED_AT_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})\+08:00$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# 奧丁丁端對「沒有住宿明細」的訂單塞的佔位值。寫進 D1 會變成 1970 年的假住宿日，
# 比留空更難發現 —— 一律轉成空字串（後端 text() 會存成 NULL），並記進報告。
EPOCH_PLACEHOLDER_DATE = "1970-01-01"


class BuildRowError(RuntimeError):
    """明細形狀不符預期，無法安全轉成報表列。"""


@dataclass
class BuildReport:
    """一次建表過程蒐集到的所有『非預期但不致命』訊號。空的才代表乾淨。"""

    unmapped: dict[tuple[str, str], list[str]] = field(default_factory=dict)
    inferred: dict[tuple[str, str], int] = field(default_factory=dict)
    nonzero_unverified: dict[str, list[str]] = field(default_factory=dict)
    unknown_extra_category: dict[str, list[str]] = field(default_factory=dict)
    unknown_addon_type: dict[str, list[str]] = field(default_factory=dict)
    amount_mismatch: list[str] = field(default_factory=list)
    no_room_items: list[str] = field(default_factory=list)
    epoch_date: list[str] = field(default_factory=list)
    ota_source_names: dict[str, int] = field(default_factory=dict)

    def has_blockers(self) -> bool:
        """會讓資料寫錯進 D1 的訊號 —— 有任何一項就不准上傳。"""
        return bool(
            self.unmapped
            or self.nonzero_unverified
            or self.unknown_extra_category
            or self.unknown_addon_type
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "unmapped": {f"{f}|{c}": v[:20] for (f, c), v in self.unmapped.items()},
            "inferred_used": {f"{f}|{c}": n for (f, c), n in self.inferred.items()},
            "nonzero_unverified_columns": {k: v[:20] for k, v in self.nonzero_unverified.items()},
            "unknown_extra_category": {k: v[:20] for k, v in self.unknown_extra_category.items()},
            "unknown_addon_type": {k: v[:20] for k, v in self.unknown_addon_type.items()},
            "amount_reconcile_mismatch": self.amount_mismatch[:50],
            "no_room_items": self.no_room_items[:50],
            "epoch_date_blanked": self.epoch_date[:50],
            "ota_source_names": dict(sorted(self.ota_source_names.items())),
        }


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #
def parse_building(room_type_raw: str | None) -> str | None:
    """複製後端 bookings.ts parseBuilding 的逐字行為（只認半形連字號 U+002D）。"""
    if not room_type_raw:
        return None
    dash_index = room_type_raw.find("-")
    if dash_index <= 0:
        return None
    building = room_type_raw[:dash_index].strip()
    return building or None


def _num(value: Any, where: str) -> float:
    if value is None:
        return 0.0
    if isinstance(value, bool):
        raise BuildRowError(f"{where}: 期待數字，拿到 bool")
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "")
    if text == "":
        return 0.0
    try:
        return float(text)
    except ValueError as exc:
        raise BuildRowError(f"{where}: 無法轉成數字 -> {value!r}") from exc


def _tidy(value: float) -> int | float:
    """整數就寫 int（SheetJS raw:false 之後與報表的 14000.0 同樣格式化成 '14000'）。"""
    rounded = round(value, 6)
    if abs(rounded - round(rounded)) < 1e-9:
        return int(round(rounded))
    return rounded


def _map_code(header: str, raw: Any, serial: str, report: BuildReport) -> str:
    table = MAPPINGS[header]
    code = "" if raw is None else str(raw).strip()
    hit = table.get(code)
    if hit is None:
        report.unmapped.setdefault((header, code), []).append(serial)
        return f"{UNMAPPED_PREFIX}{header}={code}>>"
    label, provenance = hit
    if provenance != "verified":
        key = (header, code)
        report.inferred[key] = report.inferred.get(key, 0) + 1
    return label


def _order_source(info: dict[str, Any], serial: str, report: BuildReport) -> str:
    """訂單來源。ota 單寫「實際的 OTA 平台名稱」，不是通稱『OTA』。

    真值來源見 ORDER_SOURCE_MAP 上方註解（D1 bookings.source 只出現過
    手動訂單／官網訂單／Booking.com／Agoda 四種）。
    order_ota_full_name 空的才是真缺口 —— 那時仍寫哨兵並擋上傳。
    """
    raw = info.get("order_source")
    code = "" if raw is None else str(raw).strip()
    if code != OTA_SOURCE_CODE:
        return _map_code("訂單來源", raw, serial, report)

    full_name = str(info.get(OTA_FULL_NAME_KEY) or "").strip()
    if not full_name:
        key = ("訂單來源", f"ota(缺 {OTA_FULL_NAME_KEY})")
        report.unmapped.setdefault(key, []).append(serial)
        return f"{UNMAPPED_PREFIX}訂單來源=ota(缺 {OTA_FULL_NAME_KEY})>>"
    report.ota_source_names[full_name] = report.ota_source_names.get(full_name, 0) + 1
    return full_name


def _room_type_raw(rooms: list[dict[str, Any]], serial: str) -> str:
    """'<房型全名> * <間夜數>'，多房型以 ', ' 串接，順序照 rooms[] 首次出現。"""
    order: list[str] = []
    nights: dict[str, float] = {}
    for room in rooms:
        name = room.get("room_name")
        if name is None:
            raise BuildRowError(f"{serial}: rooms[] 有一列沒有 room_name")
        name = str(name)
        if name not in nights:
            order.append(name)
            nights[name] = 0.0
        nights[name] += _num(room.get("qty"), f"{serial}: rooms[].qty")
    return ", ".join(f"{name} * {_tidy(nights[name])}" for name in order)


def _created_at(info: dict[str, Any], serial: str) -> str:
    raw = info.get("order_created_at")
    if raw is None:
        raise BuildRowError(f"{serial}: info.order_created_at 缺值")
    match = CREATED_AT_RE.match(str(raw).strip())
    if not match:
        raise BuildRowError(
            f"{serial}: info.order_created_at 格式非預期 -> {raw!r}"
            "（期待 YYYY-MM-DDTHH:MM:SS+08:00，報表是台北時間無時區標記）"
        )
    return f"{match.group(1)} {match.group(2)}"


def _date(info: dict[str, Any], key: str, serial: str) -> str:
    raw = info.get(key)
    if raw is None:
        raise BuildRowError(f"{serial}: info.{key} 缺值")
    text = str(raw).strip()
    if not DATE_RE.match(text):
        raise BuildRowError(f"{serial}: info.{key} 格式非預期 -> {raw!r}（期待 YYYY-MM-DD）")
    return text


# --------------------------------------------------------------------------- #
# 主轉換
# --------------------------------------------------------------------------- #
def build_row(detail: dict[str, Any], report: BuildReport | None = None) -> dict[str, Any]:
    """把 /orders/<單號>/detail 的 data 轉成一列報表（key = 表頭字面值）。"""
    report = report if report is not None else BuildReport()

    info = detail.get("info")
    if not isinstance(info, dict):
        raise BuildRowError("detail 沒有 info 物件")
    serial = str(info.get("order_serial") or "").strip()
    if not serial:
        raise BuildRowError("detail.info.order_serial 是空的（後端會靜默丟棄這列）")

    rooms = detail.get("rooms") or []
    extras = detail.get("extras") or []
    addons = detail.get("addons") or []
    coupons = detail.get("coupons") or []
    summary = detail.get("summary")
    if not isinstance(summary, dict) or not isinstance(summary.get("hotel"), dict):
        raise BuildRowError(f"{serial}: detail.summary.hotel 缺失")
    hotel = summary["hotel"]
    owl_exp = summary.get("purchasing_owlting_experience") or {}

    # --- extras 依 category 分流；不認得的分類要報警，不能靜默吞掉金額 ---
    extra_buckets: dict[str, float] = {h: 0.0 for h in EXTRA_CATEGORY_TO_HEADER.values()}
    for item in extras:
        category = str(item.get("category") or "")
        header = EXTRA_CATEGORY_TO_HEADER.get(category)
        amount = _num(item.get("total"), f"{serial}: extras[].total")
        if header is None:
            report.unknown_extra_category.setdefault(category, []).append(serial)
            continue
        extra_buckets[header] += amount

    # --- addons：hotel-goods 已驗證計入「加購項目」；其他型別金額非 0 才報警 ---
    addon_total = 0.0
    for item in addons:
        addon_type = str(item.get("type") or "")
        amount = _num(item.get("total"), f"{serial}: addons[].total")
        if addon_type not in VERIFIED_ADDON_TYPES and abs(amount) > 1e-9:
            report.unknown_addon_type.setdefault(addon_type, []).append(serial)
        addon_total += amount

    project_amount = sum(_num(r.get("total"), f"{serial}: rooms[].total") for r in rooms)
    discount = sum(
        _num(c.get("discount_total"), f"{serial}: coupons[].discount_total") for c in coupons
    )

    # --- 入住／退房日：奧丁丁對無住宿明細的單塞 1970-01-01，一律轉留空 ---
    checkin = _date(info, "order_start_date", serial)
    checkout = _date(info, "order_end_date", serial)
    epoch_hits = [
        key
        for key, value in (("入住", checkin), ("退房", checkout))
        if value == EPOCH_PLACEHOLDER_DATE
    ]
    if epoch_hits:
        report.epoch_date.append(
            f"{serial}（{'／'.join(epoch_hits)}日原為 {EPOCH_PLACEHOLDER_DATE}，已改留空）"
        )
        if checkin == EPOCH_PLACEHOLDER_DATE:
            checkin = ""
        if checkout == EPOCH_PLACEHOLDER_DATE:
            checkout = ""

    row: dict[str, Any] = {
        "訂單編號": serial,
        "訂購時間": _created_at(info, serial),
        "入住日期": checkin,
        "退房日期": checkout,
        "姓": str(info.get("orderer_lastname") or ""),
        "名": str(info.get("orderer_firstname") or ""),
        "客房類別": _room_type_raw(rooms, serial),
        "專案金額": _tidy(project_amount),
        "客房收入": _tidy(extra_buckets["客房收入"]),
        "館內消費": _tidy(extra_buckets["館內消費"]),
        "代售商品": 0,
        "額外項目": _tidy(extra_buckets["額外項目"]),
        "其他": _tidy(extra_buckets["其他"]),
        "加購項目": _tidy(addon_total),
        "折扣金額": _tidy(discount),
        "總金額": _tidy(_num(hotel.get("receivable_total"), f"{serial}: summary.hotel.receivable_total")),
        "已收": _tidy(_num(hotel.get("paid_total"), f"{serial}: summary.hotel.paid_total")),
        "未收": _tidy(_num(hotel.get("unpaid_total"), f"{serial}: summary.hotel.unpaid_total")),
        "退款": _tidy(_num(hotel.get("refund_total"), f"{serial}: summary.hotel.refund_total")),
        "自主取消手續費": 0,
        "奧丁丁體驗費用": 0,
        "訂單來源": _order_source(info, serial, report),
        # 實測 order_ota_serial 與 D1 bookings.ota_order_no 逐字相同（兩筆對照，2026-07-26）
        "OTA 訂單編號": str(info.get("order_ota_serial") or ""),
        "顧客來源": _map_code("顧客來源", info.get("order_from"), serial, report),
        "官網金流": _map_code("官網金流", info.get("order_payment_name"), serial, report),
        "付款狀態": _map_code("付款狀態", info.get("order_status"), serial, report),
    }

    # --- 三個沒有真值可驗的零欄位：候選來源一出現非 0 就報警 ---
    candidates = {
        "自主取消手續費": _num(hotel.get("fee"), f"{serial}: summary.hotel.fee"),
        "奧丁丁體驗費用": _num(
            owl_exp.get("receivable_total"), f"{serial}: summary.purchasing_owlting_experience"
        ),
        "代售商品": float(len(detail.get("owlting_experience") or [])),
    }
    for header in UNVERIFIED_ZERO_HEADERS:
        if abs(candidates.get(header, 0.0)) > 1e-9:
            report.nonzero_unverified.setdefault(header, []).append(serial)

    # --- 上游資料本身就壞掉的單：沒有房間項目 ---
    if not rooms:
        report.no_room_items.append(serial)

    # --- 帳務自我對帳：總金額應等於七個明細欄之和 ---
    parts = sum(
        float(row[h])
        for h in ("專案金額", "客房收入", "館內消費", "代售商品", "額外項目", "其他", "加購項目")
    )
    if abs(parts - float(row["總金額"])) > 0.5:
        report.amount_mismatch.append(f"{serial}: 明細合計 {_tidy(parts)} != 總金額 {row['總金額']}")

    return row


def build_rows(details: list[dict[str, Any]], report: BuildReport | None = None):
    report = report if report is not None else BuildReport()
    return [build_row(d, report) for d in details], report


# --------------------------------------------------------------------------- #
# 寫檔
# --------------------------------------------------------------------------- #
def write_workbook(rows: list[dict[str, Any]], path: pathlib.Path) -> pathlib.Path:
    """把列寫成 xlsx。0 列就不寫 —— 後端遇到只有表頭的檔會靜默回 imported:0。"""
    if not rows:
        raise BuildRowError(
            "拒絕產生 0 資料列的 xlsx：後端對只有表頭的檔會回 200 {imported:0,total:0}，"
            "看起來成功但一筆都沒進，這是靜默失敗"
        )
    workbook = openpyxl.Workbook()
    ws = workbook.active
    ws.title = SHEET_TITLE
    ws.append(HEADERS)
    for row in rows:
        missing = [h for h in HEADERS if h not in row]
        if missing:
            raise BuildRowError(f"列缺欄位 {missing}（訂單 {row.get('訂單編號')}）")
        # 空字串一律寫成真正的空白格：後端 text() 對 "" 與 null 都回 null，
        # 但空白格在 Excel 裡看得出來是「沒有值」，不會被誤讀成一個空字串。
        ws.append([None if row[h] == "" else row[h] for h in HEADERS])
    path.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(str(path))
    workbook.close()
    return path


def verify_workbook(path: pathlib.Path, expected_rows: int) -> dict[str, Any]:
    """寫完自己讀回來驗（不信 save() 沒拋錯就算成功）。"""
    workbook = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    try:
        ws = workbook[workbook.sheetnames[0]]
        grid = list(ws.iter_rows(values_only=True))
    finally:
        workbook.close()
    if not grid:
        raise BuildRowError(f"{path} 讀回來是空的")
    header = [c if c is not None else "" for c in grid[0]]
    if header != HEADERS:
        raise BuildRowError(
            f"{path} 讀回來的表頭與規格不符\n  預期: {HEADERS}\n  實得: {header}"
        )
    data_rows = [r for r in grid[1:] if any(c is not None and str(c).strip() for c in r)]
    if len(data_rows) != expected_rows:
        raise BuildRowError(
            f"{path} 讀回來 {len(data_rows)} 列，預期 {expected_rows} 列"
        )
    missing_required = [h for h in REQUIRED_HEADERS if h not in header]
    if missing_required:
        raise BuildRowError(f"{path} 缺少後端必填表頭: {missing_required}")
    return {
        "path": str(path),
        "size": path.stat().st_size,
        "sheet": workbook.sheetnames[0] if workbook.sheetnames else SHEET_TITLE,
        "data_rows": len(data_rows),
        "header_ok": True,
    }
