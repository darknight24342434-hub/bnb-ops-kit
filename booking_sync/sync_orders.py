# -*- coding: utf-8 -*-
"""奧丁丁同步收集器主流程（唯讀取數 → 產 Excel → 統計；上傳預設關閉）。

流程（外層有執行鎖，鎖齡 30 分鐘，作法同 odin_daily.py）：
  1. auth        取得授權並實打一發 GET 驗證（不是拿到標頭就宣布成功）
  2. list        翻完全部分頁拿全量訂單（不帶任何日期窗、不帶 status）
  3. detail      逐單抓明細（報表 26 欄有 19 欄只有明細才有）
                 授權類錯誤 = 熔斷：第一次遇到就中止整批、不重試；
                 其他暫時性錯誤維持重試
  4. build       轉成報表列 + 蒐集所有對照缺口
  5. write       寫 xlsx 並「讀回來驗表頭與列數」
                 有對照缺口 -> 寫進 quarantine/ 且檔名帶 .BLOCKED，
                 out/ 只放乾淨可用的檔（帶缺陷的檔不准長得跟正常檔一樣）
  6. upload      預設不執行；要跑得明寫 --upload，且有對照缺口一律拒絕上傳

不得靜默失敗：每一步拿到非預期結果就拋 SyncError，訊息開頭就是哪一步爆的。
對 owlting.com 只發 GET（owlnest_client 內建非 GET 阻擋）。
授權權杖與客人姓名一律不印、不寫檔。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import sys
import threading
import time

import openpyxl
from concurrent.futures import CancelledError, ThreadPoolExecutor, as_completed
from typing import Any

sys.path.insert(0, str(pathlib.Path(__file__).parent))
sys.stdout.reconfigure(encoding="utf-8")

from build_xlsx import (  # noqa: E402
    HEADERS,
    BuildReport,
    build_row,
    parse_building,
    write_workbook,
    verify_workbook,
)
from owlnest_client import (  # noqa: E402
    AuthHeaders,
    OwlNestAuthError,
    OwlNestClient,
    OwlNestError,
    _GetOnlySession,
)

TOOL_DIR = pathlib.Path(__file__).parent
OUT_DIR = TOOL_DIR / "out"
QUARANTINE_DIR = TOOL_DIR / "quarantine"
EVIDENCE_DIR = TOOL_DIR / "evidence"

# 執行鎖：與 odin_daily.py 同一套作法（鎖齡 30 分鐘），避免將來排程重疊互踩
LOCK_PATH = TOOL_DIR / "run.lock"
LOCK_MAX_AGE_SEC = 30 * 60

# 帶 blocker 的檔案不准長得跟乾淨檔一樣、也不准躺在 out/ 讓人誤上傳
BLOCKED_SUFFIX = ".BLOCKED"

# 現行報表的日期窗（odin_daily.py 第 88-90 行）：入住日 today-7 ~ today+60
REPORT_WINDOW_BACK_DAYS = 7
REPORT_WINDOW_FORWARD_DAYS = 60

WORKER_BASE_URL = os.environ.get("BNB_WORKER_URL", "https://bnb-ops-worker.example.workers.dev")
IMPORT_PATH = "/admin/import-bookings"
IMPORT_MAX_ATTEMPTS = 3
IMPORT_RETRY_DELAYS_SEC = (5, 15)
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

DETAIL_MAX_ATTEMPTS = 3


class SyncError(RuntimeError):
    def __init__(self, stage: str, message: str) -> None:
        self.stage = stage
        super().__init__(f"[{stage}] {message}")


_print_lock = threading.Lock()


def say(text: str = "") -> None:
    with _print_lock:
        print(text, flush=True)


# --------------------------------------------------------------------------- #
# 執行鎖（照抄 odin_daily.py acquire_lock 的判準：鎖齡 30 分鐘）
# --------------------------------------------------------------------------- #
def acquire_lock(lock_path: pathlib.Path = LOCK_PATH, max_age_sec: int = LOCK_MAX_AGE_SEC) -> bool:
    """拿到鎖回 True；上一輪還在跑（鎖還新）回 False。

    建檔用 O_CREAT|O_EXCL，由作業系統保證「檢查與建立」是同一個不可分割的動作。
    先前寫法是先 exists() 再 write_text()，兩個動作之間有空隙——實測兩支同瞬間
    起跑會雙雙認為自己拿到鎖，執行緒鎚測 200 輪更是全員同時取得。錯開數百毫秒
    的排程場景擋得住，同瞬間雙開擋不住。
    """
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        try:
            age = dt.datetime.now().timestamp() - lock_path.stat().st_mtime
        except OSError:
            # 鎖在我們查看的瞬間被別支移走了，讓對方去跑這一輪。
            return False
        if age < max_age_sec:
            return False
        # 鎖已過期＝上一輪多半是被硬砍。移除後再爭一次，同樣走 O_EXCL，
        # 所以多支同時發現過期時仍只有一支搶得到。任何一步失敗都當作「沒搶到」
        # 而不是往外拋——搶鎖失敗是正常結果，不該讓整輪同步崩掉。
        # （Windows 上刪除別支正開著的檔會回存取被拒，不是檔案不存在。）
        try:
            lock_path.unlink()
        except OSError:
            return False
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except OSError:
            return False
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(str(dt.datetime.now()))
    return True


def release_lock(lock_path: pathlib.Path = LOCK_PATH) -> None:
    try:
        lock_path.unlink(missing_ok=True)
    except OSError:
        pass


# --------------------------------------------------------------------------- #
# 步驟 3：並行抓明細（每個工人一條自己的 session，共用同一組授權標頭）
# --------------------------------------------------------------------------- #
def fetch_details(
    auth: AuthHeaders,
    serials: list[str],
    workers: int,
    client_factory: Any | None = None,
) -> tuple[dict[str, dict[str, Any]], int]:
    """逐單抓明細。

    授權類錯誤（OwlNestAuthError）= 熔斷：第一次遇到就中止整批、不重試、
    尚未開跑的單直接放棄。權杖中途失效時再重試只是拿無效權杖去洗奧丁丁，
    N 筆 x 3 次 + 每次退避睡眠，換來的必然是同一個 30003。
    其他暫時性錯誤維持原本的重試（DETAIL_MAX_ATTEMPTS 次）。
    """
    results: dict[str, dict[str, Any]] = {}
    failures: dict[str, str] = {}
    done = 0
    skipped = 0
    total = len(serials)
    request_count = 0
    local = threading.local()
    auth_dead = threading.Event()
    auth_error: list[str] = []
    clients: list[OwlNestClient] = []
    clients_lock = threading.Lock()

    def build_client() -> OwlNestClient:
        if client_factory is not None:
            return client_factory(auth)
        return OwlNestClient(auth=auth, session=_GetOnlySession())

    def client_for_thread() -> OwlNestClient:
        client = getattr(local, "client", None)
        if client is None:
            client = build_client()
            local.client = client
            with clients_lock:
                clients.append(client)
        return client

    def work(serial: str) -> tuple[str, dict[str, Any] | None, str, bool]:
        if auth_dead.is_set():  # 熔斷後才輪到的單：一發請求都不要送
            return serial, None, "", True
        client = client_for_thread()
        last = ""
        for attempt in range(1, DETAIL_MAX_ATTEMPTS + 1):
            try:
                return serial, client.fetch_order_detail(serial), "", False
            except OwlNestAuthError as exc:
                auth_dead.set()
                if not auth_error:
                    auth_error.append(str(exc))
                return serial, None, str(exc), False
            except OwlNestError as exc:
                last = str(exc)
                if attempt < DETAIL_MAX_ATTEMPTS:
                    if auth_dead.is_set():
                        break
                    time.sleep(0.6 * attempt)
        return serial, None, last, False

    cancel_swept = False
    try:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(work, s) for s in serials]
            for future in as_completed(futures):
                done += 1
                try:
                    serial, detail, error, was_skipped = future.result()
                except CancelledError:
                    skipped += 1
                    continue
                if was_skipped:
                    skipped += 1
                elif detail is None:
                    failures[serial] = error
                else:
                    results[serial] = detail
                if auth_dead.is_set() and not cancel_swept:
                    # 第一次踩到授權失效：把還沒開跑的工作全部取消。
                    # 真正的止血是 work() 開頭那道 auth_dead 檢查（連取消不掉的
                    # 也會直接空手返回），cancel() 只是讓它收得更快。
                    cancel_swept = True
                    cancelled = sum(1 for f in futures if f.cancel())
                    say(f"  ★ 授權失效 —— 熔斷：立即中止整批，取消尚未開跑的 {cancelled} 筆，"
                        f"其餘 {total - done - cancelled} 筆一發請求都不會送出。")
                if not auth_dead.is_set() and (done % 100 == 0 or done == total):
                    say(f"  ...明細 {done}/{total}（失敗 {len(failures)}）")
    finally:
        with clients_lock:
            for client in clients:
                client.close()

    if auth_dead.is_set():
        raise SyncError(
            "detail.auth",
            "抓明細途中授權失效（權杖過期／被撤銷）。已立即中止整批、不重試、"
            f"未送出後續請求（已完成 {len(results)}/{total}）。原始錯誤：{auth_error[0] if auth_error else '未知'}",
        )

    if failures:
        sample = "; ".join(f"{k} -> {v}" for k, v in list(failures.items())[:5])
        raise SyncError(
            "detail",
            f"{len(failures)}/{total} 筆訂單明細抓不到（已各重試 {DETAIL_MAX_ATTEMPTS} 次）。"
            f"前幾筆：{sample}。不產出殘缺檔案。",
        )
    return results, request_count


# --------------------------------------------------------------------------- #
# 步驟 6：上傳（預設不執行）
# --------------------------------------------------------------------------- #
def load_import_token() -> str:
    import os

    for var_name in ("PMS_IMPORT_TOKEN", "ODIN_IMPORT_TOKEN"):
        token = os.environ.get(var_name, "").strip()
        if token:
            return token
    token_file = os.environ.get("PMS_IMPORT_TOKEN_FILE", "").strip()
    if token_file:
        path = pathlib.Path(token_file)
        if path.is_file():
            token = path.read_text(encoding="utf-8").strip()
            if token:
                return token
    raise SyncError(
        "upload.token",
        "找不到匯入權杖：請設定環境變數 PMS_IMPORT_TOKEN 或 ODIN_IMPORT_TOKEN（詳見 .env.example）",
    )


def is_transient_import_failure(status_code: int, payload: dict[str, Any]) -> bool:
    """照抄 odin_daily.py 的重試判準，避免新收集器在這點上退化。"""
    if status_code == 429 or status_code >= 500:
        return True
    if status_code != 400 or payload.get("error") != "import_failed":
        return False
    message = str(payload.get("message", "")).lower()
    return "d1_error" in message and any(
        marker in message
        for marker in ("timeout", "timed out", "storage operation", "object to be reset", "reset")
    )


# 後端對每一列做一次資料庫寫入，而雲端對「單次請求能發幾次資料庫呼叫」有上限。
# 現行報表管線每次只有 90 幾列所以從沒撞到；全量 907 列一次送就會被擋下
# （400 import_failed / Too many API requests by single Worker invocation）。
# 分批不只是繞過限制——一次請求塞近千列本來就是壞設計，中途失敗會整批不明。
UPLOAD_BATCH_ROWS = 200


def upload_in_batches(path: pathlib.Path, rows: int) -> dict[str, Any]:
    """把整份報表切成數批分別上傳，回傳合計結果。

    每批都是一份格式完整的報表（同樣的表頭），所以後端解析路徑完全不變。
    任一批失敗就整體失敗——已送出的批次是逐筆更新，重跑會覆蓋成相同的值，
    不會產生半套資料。
    """
    if rows <= 0:
        raise SyncError("upload", "拒絕上傳 0 列的檔案（後端會回 200 imported:0，看起來成功但空的）")

    wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    try:
        ws = wb[wb.sheetnames[0]]
        all_rows = [list(r) for r in ws.iter_rows(values_only=True)]
    finally:
        wb.close()
    if len(all_rows) < 2:
        raise SyncError("upload", "報表沒有資料列")
    header, body = all_rows[0], all_rows[1:]

    totals = {"ok": True, "total": 0, "imported": 0, "updated": 0, "batches": 0}
    batch_dir = path.parent / "batches"
    batch_dir.mkdir(parents=True, exist_ok=True)
    for start in range(0, len(body), UPLOAD_BATCH_ROWS):
        chunk = body[start:start + UPLOAD_BATCH_ROWS]
        part = batch_dir / f"{path.stem}.part{start // UPLOAD_BATCH_ROWS + 1:02d}.xlsx"
        out = openpyxl.Workbook()
        sheet = out.active
        sheet.append(header)
        for row in chunk:
            sheet.append(row)
        out.save(str(part))
        out.close()

        say(f"      上傳第 {totals['batches'] + 1} 批（{len(chunk)} 列）…")
        result = upload_xlsx(part, len(chunk))
        totals["batches"] += 1
        for key in ("total", "imported", "updated"):
            totals[key] += int(result.get(key) or 0)
        part.unlink(missing_ok=True)

    return totals


def upload_xlsx(path: pathlib.Path, rows: int) -> dict[str, Any]:
    import requests  # noqa: PLC0415

    if rows <= 0:
        raise SyncError("upload", "拒絕上傳 0 列的檔案（後端會回 200 imported:0，看起來成功但空的）")
    token = load_import_token()
    url = f"{WORKER_BASE_URL}{IMPORT_PATH}"
    last_error = ""
    for attempt in range(1, IMPORT_MAX_ATTEMPTS + 1):
        try:
            with path.open("rb") as handle:
                response = requests.post(
                    url,
                    headers={"x-admin-token": token},
                    files={"file": (path.name, handle, XLSX_MIME)},
                    timeout=180,
                )
            content_type = response.headers.get("content-type", "")
            payload = response.json() if content_type.startswith("application/json") else {}
            if response.status_code < 400 and payload.get("ok") is not False:
                if "total" not in payload:
                    raise SyncError(
                        "upload",
                        f"後端回 {response.status_code} 但沒有 total 欄位：{payload}",
                    )
                return payload
            if not is_transient_import_failure(response.status_code, payload):
                raise SyncError(
                    "upload",
                    f"匯入被拒 status={response.status_code} body={json.dumps(payload, ensure_ascii=False)}",
                )
            last_error = f"transient status={response.status_code} body={payload}"
        except (requests.Timeout, requests.ConnectionError) as exc:
            last_error = f"{exc.__class__.__name__}: {exc}"
        if attempt < IMPORT_MAX_ATTEMPTS:
            delay = IMPORT_RETRY_DELAYS_SEC[attempt - 1]
            say(f"  上傳第 {attempt} 次失敗（可重試）：{last_error}；{delay}s 後再試")
            time.sleep(delay)
    raise SyncError("upload", f"重試 {IMPORT_MAX_ATTEMPTS} 次仍失敗：{last_error}")


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="奧丁丁全量訂單同步收集器（唯讀）")
    parser.add_argument("--upload", action="store_true",
                        help="真的上傳到後端 /admin/import-bookings（預設關閉）")
    parser.add_argument("--limit", type=int, default=0,
                        help="只處理前 N 筆（冒煙用，0 = 全量）")
    parser.add_argument("--workers", type=int, default=6, help="明細並行數（預設 6）")
    parser.add_argument("--page-size", type=int, default=500, help="清單頁大小（參數名是 limit）")
    parser.add_argument("--auth", choices=["browserless", "browser"], default="browserless",
                        help="授權取得方式優先序（失敗會自動退到另一條）")
    parser.add_argument("--out-dir", default=str(OUT_DIR))
    parser.add_argument("--quarantine-dir", default=str(QUARANTINE_DIR),
                        help="有 blocker 時，帶缺陷的檔案改寫到這裡（檔名帶 .BLOCKED）")
    parser.add_argument("--no-lock", action="store_true",
                        help="不取執行鎖（只給測試用；正式排程一律要鎖）")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """執行鎖在最外層：拿不到鎖就整輪不跑，拿到鎖無論成敗都要還。"""
    args = _parse_args(argv)
    if args.no_lock:
        return _run(args)
    lock_path = LOCK_PATH  # 模組層變數，測試可替換
    if not acquire_lock(lock_path):
        age_min = (dt.datetime.now().timestamp() - lock_path.stat().st_mtime) / 60
        say(f"上一輪還在跑（{lock_path} 存在，鎖齡 {age_min:.1f} 分 < "
            f"{LOCK_MAX_AGE_SEC // 60} 分），本輪跳過不重疊。")
        return 0
    say(f"取得執行鎖 {lock_path}")
    try:
        return _run(args)
    finally:
        release_lock(lock_path)
        say(f"已釋放執行鎖 {lock_path}")


def _run(args: argparse.Namespace) -> int:
    started = time.time()
    today = dt.date.today()
    stamp = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    out_dir = pathlib.Path(args.out_dir)
    quarantine_dir = pathlib.Path(args.quarantine_dir)

    say("=" * 72)
    say(f"奧丁丁同步收集器  今天={today}  上傳={'開' if args.upload else '關（預設）'}")
    say("=" * 72)

    # --- 1. auth ---
    say("[1/6] 取得授權…")
    client = OwlNestClient(log=lambda m: say("      " + m))
    try:
        auth = client.authenticate(prefer=args.auth)
    except OwlNestError as exc:
        raise SyncError("auth", str(exc)) from exc
    say(f"      授權方式={auth.method}；標頭名稱={auth.names()}（值不印）")

    # --- 2. list ---
    say(f"[2/6] 抓全量訂單清單（page_size={args.page_size}，不帶日期窗、不帶 status）…")
    t0 = time.time()
    try:
        orders = client.fetch_all_orders(page_size=args.page_size)
    except OwlNestError as exc:
        raise SyncError("list", str(exc)) from exc
    list_sec = time.time() - t0
    say(f"      清單共 {len(orders)} 筆，耗時 {list_sec:.2f}s")
    if not orders:
        raise SyncError("list", "全量清單回 0 筆 —— 這不可能是正常狀態，停手")

    serials = [str(o["order_serial"]) for o in orders]
    if args.limit:
        serials = serials[: args.limit]
        say(f"      --limit {args.limit}：只處理前 {len(serials)} 筆")

    # --- 3. detail ---
    say(f"[3/6] 抓每筆訂單明細（{len(serials)} 筆，{args.workers} 條並行）…")
    t0 = time.time()
    details, _ = fetch_details(auth, serials, args.workers)
    detail_sec = time.time() - t0
    say(f"      明細 {len(details)} 筆全數到齊，耗時 {detail_sec:.2f}s "
        f"（平均 {detail_sec / max(len(details), 1) * 1000:.0f}ms/筆）")

    # --- 4. build ---
    say("[4/6] 轉成報表列…")
    report = BuildReport()
    rows = [build_row(details[s], report) for s in serials]
    say(f"      產出 {len(rows)} 列 × {len(HEADERS)} 欄")

    # --- 5. write + 讀回驗證（有 blocker 就不准落在 out/） ---
    blocked = report.has_blockers()
    if blocked:
        # 帶缺陷的檔跟乾淨檔長一樣 = 有人會誤上傳。隔離區 + .BLOCKED 檔名，
        # out/ 永遠只放乾淨可用的檔。
        xlsx_path = quarantine_dir / f"odin_sync_{stamp}{BLOCKED_SUFFIX}.xlsx"
        say(f"[5/6] 有對照缺口 —— 檔案寫進隔離區（out/ 不放）：{xlsx_path}")
    else:
        xlsx_path = out_dir / f"odin_sync_{stamp}.xlsx"
        say("[5/6] 寫檔並讀回驗證…")
    write_workbook(rows, xlsx_path)
    verified = verify_workbook(xlsx_path, expected_rows=len(rows))
    say(f"      檔案 {verified['path']}")
    say(f"      讀回驗證：sheet={verified['sheet']} 表頭相符=True 資料列={verified['data_rows']} "
        f"大小={verified['size']} bytes")
    if blocked:
        say("      ★ 這是隔離檔，不可上傳；out/ 目錄不會出現這一份。")

    # --- 統計 ---
    # 入住日可能留空（原本是 1970-01-01 佔位值），min/max 與視窗判斷都要先排除
    dated = [r for r in rows if r["入住日期"]]
    undated = [r for r in rows if not r["入住日期"]]
    checkins = sorted(r["入住日期"] for r in dated)
    cutoff = (today + dt.timedelta(days=REPORT_WINDOW_FORWARD_DAYS)).isoformat()
    back = (today - dt.timedelta(days=REPORT_WINDOW_BACK_DAYS)).isoformat()
    far_future = [r for r in dated if r["入住日期"] > cutoff]
    before_window = [r for r in dated if r["入住日期"] < back]
    in_window = [r for r in dated if back <= r["入住日期"] <= cutoff]
    cancelled = [r for r in rows if r["付款狀態"] == "已取消"]
    buildings: dict[str, int] = {}
    for r in rows:
        key = parse_building(r["客房類別"]) or "(無館別)"
        buildings[key] = buildings.get(key, 0) + 1
    status_counts: dict[str, int] = {}
    for r in rows:
        status_counts[r["付款狀態"]] = status_counts.get(r["付款狀態"], 0) + 1

    say()
    say("=" * 72)
    say("統計")
    say("=" * 72)
    say(f"  總筆數                 : {len(rows)}")
    say(f"  入住日最早             : {checkins[0] if checkins else '（無）'}")
    say(f"  入住日最晚             : {checkins[-1] if checkins else '（無）'}")
    say(f"  入住日留空             : {len(undated)} 筆（原本是奧丁丁的 1970-01-01 佔位值）")
    say(f"  遠期訂單（入住 > {cutoff}）: {len(far_future)} 筆  ← 現行報表窗外，抓不到的")
    say(f"  舊訂單（入住 < {back}） : {len(before_window)} 筆  ← 現行報表窗外，抓不到的")
    say(f"  落在現行報表窗內       : {len(in_window)} 筆（入住 {back} ~ {cutoff}）")
    say(f"  已取消訂單             : {len(cancelled)} 筆")
    say(f"  付款狀態分佈           : {json.dumps(status_counts, ensure_ascii=False, sort_keys=True)}")
    say(f"  館別分佈               : {json.dumps(buildings, ensure_ascii=False, sort_keys=True)}")
    if far_future:
        say("  遠期訂單清單（入住日 / 訂單編號 / 付款狀態，姓名不印）:")
        for r in sorted(far_future, key=lambda x: x["入住日期"])[:40]:
            say(f"    {r['入住日期']}  {r['訂單編號']}  {r['付款狀態']}")

    # --- 對照缺口 ---
    say()
    say("=" * 72)
    say("對照缺口與警訊")
    say("=" * 72)
    gaps = report.as_dict()
    if report.unmapped:
        say("  ★ 有不認得的代碼（已寫入哨兵字串，這種檔案禁止上傳）:")
        for key, serials_hit in report.unmapped.items():
            say(f"      {key} 共 {len(serials_hit)} 筆")
    else:
        say("  不認得的代碼           : 無")
    if report.inferred:
        say("  推測對照（無真值可驗，用了幾次）:")
        for (field_name, code), count in sorted(report.inferred.items()):
            say(f"      {field_name} 代碼 {code!r} x{count}")
    else:
        say("  推測對照               : 無")
    say(f"  三個零欄位候選非 0     : {gaps['nonzero_unverified_columns'] or '無'}")
    say(f"  不認得的 extras 分類   : {gaps['unknown_extra_category'] or '無'}")
    say(f"  不認得的 addons 型別   : {gaps['unknown_addon_type'] or '無'}")
    say(f"  OTA 平台名稱分佈       : {json.dumps(gaps['ota_source_names'], ensure_ascii=False) or '無'}")
    say(f"  總金額對帳不符         : {len(report.amount_mismatch)} 筆")
    for line in report.amount_mismatch[:5]:
        say(f"      {line}")
    say(f"  沒有房間項目的訂單     : {len(report.no_room_items)} 筆"
        + (f"（{', '.join(report.no_room_items[:6])}）" if report.no_room_items else ""))
    say(f"  1970-01-01 已改留空    : {len(report.epoch_date)} 筆（奧丁丁端的佔位值，不寫進檔案）")
    for line in report.epoch_date[:6]:
        say(f"      {line}")

    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    gap_path = EVIDENCE_DIR / f"sync_gaps_{stamp}.json"
    gap_path.write_text(
        json.dumps(
            {
                "generated_at": dt.datetime.now().isoformat(timespec="seconds"),
                "xlsx": str(xlsx_path),
                "quarantined": blocked,
                "rows": len(rows),
                "checkin_min": checkins[0] if checkins else None,
                "checkin_max": checkins[-1] if checkins else None,
                "checkin_blank_count": len(undated),
                "far_future_count": len(far_future),
                "far_future_cutoff": cutoff,
                "status_counts": status_counts,
                "buildings": buildings,
                "gaps": gaps,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    say(f"  缺口報告               : {gap_path}")

    # --- 6. upload ---
    say()
    say("=" * 72)
    if not args.upload:
        say("[6/6] 上傳：未執行（預設關閉）。要上傳請加 --upload，切換由上層決定。")
        say(f"       檔案就在：{xlsx_path}"
            + ("（隔離區，不可上傳）" if blocked else "（乾淨可用）"))
    elif blocked:
        raise SyncError(
            "upload",
            "有對照缺口（不認得的代碼／非 0 的未驗證欄位／不認得的分類），"
            f"上傳會把錯的值寫進 D1，拒絕上傳。檔案已隔離在 {xlsx_path}，"
            f"缺口報告：{gap_path}",
        )
    else:
        say("[6/6] 上傳中…")
        result = upload_in_batches(xlsx_path, len(rows))
        say(f"       後端回應：{json.dumps(result, ensure_ascii=False, sort_keys=True)}")
        if int(result.get("total", 0)) != len(rows):
            raise SyncError(
                "upload",
                f"後端說收到 {result.get('total')} 列，我送了 {len(rows)} 列，對不上",
            )

    client.close()
    say()
    say(f"全程耗時 {time.time() - started:.2f}s；對 owlting.com 只發 GET。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SyncError as exc:
        print(f"\n失敗：{exc}", file=sys.stderr)
        raise SystemExit(2) from exc
    except OwlNestError as exc:
        print(f"\n失敗：{exc}", file=sys.stderr)
        raise SystemExit(3) from exc
