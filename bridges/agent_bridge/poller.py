# -*- coding: utf-8 -*-
"""AI小幫手拉取橋接：local-node 輪詢器（契約正本＝_交接\\AI小幫手拉取橋接_介面契約_20260726.md）。

方向：AI小幫手（local-node）自己定時去雲端拉待回覆訊息，回完送回去。雲端不需要找得到 local-node。

每一輪（預設 20 秒）：
  1. GET  {worker}/there/bridge/pending（帶 x-bridge-token）——空則靜默。
  2. 逐筆組 prompt（對話歷史＋客人訊息走 argv；民宿知識走本目錄 AGENTS.md 自動注入；
     人格走 HERMES_HOME 的 SOUL.md 自動注入）→ 叫本機 hermes 一次性生成（-z）。
  3. POST {worker}/there/bridge/reply。送出權在雲端（LINE 守門邏輯只存在一份），
     本器讀取文字、圖片與貼圖脈絡，只產回覆草稿、不碰 LINE API。

鐵則：
  * 授權失敗（401/403 或 body error=unauthorized）＝熔斷：寫 circuit_breaker.json
    後停止；下次啟動看到熔斷檔直接不跑（排程 5 分鐘保活也不會變成重試風暴）。
    要復役由人工刪 circuit_breaker.json。token 檔缺失／解不開同樣熔斷。
  * HTTP 200 但 body 非 ok 一律當失敗，別只看狀態碼。
  * 生成失敗／守門被拒：記日誌、跳下一筆，絕不把錯誤內容當回覆送出。
  * 執行鎖用 O_CREAT|O_EXCL 原子建檔（抄 odin_sync 修正後的 acquire_lock），
    活著的輪詢器每輪與每筆前都摸一下鎖檔 mtime 當心跳；鎖齡超過 10 分鐘視為死鎖可接手。
  * 日誌 JSON lines 落本目錄 poller.log：絕不記 token、絕不記客人姓名與訊息內容，
    只記 id 與長度。

hermes 一次性呼叫配方（2026-07-26 盤查實證）：
  hermes.exe -z "<prompt>" -t todo --usage-file last_usage.json
  cwd=本目錄（讓 AGENTS.md 注入）、env 帶 PYTHONUTF8=1、stdout 即純回覆文字。
  出口碼 0=成功、1=agent 失敗或空回覆、2=參數錯。
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BRIDGE_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(BRIDGE_DIR))

from secret_loader import SecretLoadError, read_secret  # noqa: E402

CONFIG_PATH = BRIDGE_DIR / "config.json"
LOG_PATH = BRIDGE_DIR / "poller.log"
LOCK_PATH = BRIDGE_DIR / "poller.lock"
BREAKER_PATH = BRIDGE_DIR / "circuit_breaker.json"
USAGE_PATH = BRIDGE_DIR / "last_usage.json"
AGENTS_PATH = BRIDGE_DIR / "AGENTS.md"
MEDIA_ARCHIVE_DIR = BRIDGE_DIR / "media_archive"
STICKER_PREVIEW_BASE = "https://stickershop.line-scdn.net/stickershop/v1/sticker"
STICKER_PREVIEW_MAX_BYTES = 5 * 1024 * 1024

# 鎖齡：輪詢器每輪（20 秒）與每筆處理前都會摸鎖檔 mtime；單筆最長
# hermes 120s + HTTP 30s ≈ 150s，10 分鐘沒心跳＝上一支已死，可接手。
LOCK_MAX_AGE_SEC = 10 * 60
# main() 結束碼：0 正常/中斷、2 熔斷跳閘、3 熔斷仍開著、4 鎖被別支佔用。
# 4 與 0 分開，外層啟動器（run_codex_line_bridge.vbs）才能認出「已有一支在跑」而自行收工，
# 不會每分鐘重開一支空轉。
EXIT_LOCK_BUSY = 4

# argv 經 CreateProcess 上限 32,767 字元；prompt 預算留安全邊際。
PROMPT_BUDGET_CHARS = 28000
GUEST_TEXT_CAP = 4000
BOOKING_JSON_CAP = 2000
HISTORY_MAX_TURNS = 20

# hermes 單檔注入動態上限＝模型窗(272k tokens)×4字元×6% ≈ 65,280 字元；
# AGENTS.md 超過這條會被頭尾截斷，先在日誌警告。
KNOWLEDGE_WARN_CHARS = 60000
QA_CONTEXT_MAX_CHARS = 10000

QA_TOPIC_MAP = {
    "停車": (1,), "車位": (1,),
    "烤肉": (2, 33, 37), "燒肉": (2, 33), "烤網": (2, 33), "瓦斯": (2, 37),
    "早餐": (3, 31), "晚餐": (3, 31), "餐飲": (3, 31, 32),
    "訂房": (4,), "下單": (4,),
    "包棟": (5, 25, 28), "報價": (5, 28), "試算": (5, 28),
    "寵物": (6,), "帶狗": (6,), "帶貓": (6,),
    "匯款": (7, 12), "轉帳": (7, 12), "訂金": (7, 12, 23), "尾款": (12,),
    "押金": (9, 23), "退款": (9, 23), "取消": (23,),
    "人數": (10, 25, 27), "加人": (10, 27), "加床": (26,), "小孩": (27,),
    "提前入住": (11,), "延後退房": (11,), "夜衝": (57,),
    "生啤酒": (8, 13), "啤酒機": (8, 13),
    "設施": (13, 36), "嬰兒": (14,), "溫奶": (14,), "消毒鍋": (14,),
    "廚房": (15, 34), "鍋子": (15,), "咖啡機": (16,),
    "房型": (17, 25, 32, 54, 55), "館別": (17, 54, 55, 58),
    "空房": (18, 30), "有房": (18,), "滿房": (18, 30), "候補": (30,),
    "唱歌": (19,), "ktv": (19, 13), "交通": (20,), "怎麼走": (20,),
    "折扣": (21,), "優惠": (21,), "密碼": (22, 38), "自助入住": (22,),
    "發票": (29,), "統編": (29,), "點心": (32,), "景點": (35,),
    "飲水機": (36,), "抽油煙機": (36,), "氣泡機": (36,), "製冰機": (36,),
    "wifi": (38,), "毛巾": (39,), "沐浴乳": (39,), "麻將": (40,),
    "netflix": (41,), "switch": (41,), "洗碗機": (42,), "充電樁": (43,),
    "注意事項": (44, 46), "退房": (11, 45, 53), "規定": (44, 46),
    "房間吃": (47,), "門鎖": (22, 48), "磁扣": (48,), "打掃": (49,),
    "弄壞": (50,), "賠償": (50,), "忘東西": (51,), "寄送": (51,),
    "受傷": (52,), "合作": (56,), "業配": (56,), "新館": (58,),
    "馬桶": (59,), "熱水": (60,), "電視": (41, 61), "冷氣": (62,), "跳電": (63,),
}

USER_AGENT = "bnb-agent-poller/1.0"


class CircuitOpen(Exception):
    """授權類／憑證類失敗：整台熔斷，人工排除後才復役。"""

    def __init__(self, reason: str, detail: str = "") -> None:
        self.reason = reason
        self.detail = detail
        super().__init__(f"{reason}: {detail}" if detail else reason)


class RoundFailure(Exception):
    """本輪拉單失敗（非授權類）：記日誌、這輪跳過、下輪再試。"""


class ItemFailure(Exception):
    """單筆回送失敗（非授權類）：記日誌、跳下一筆。"""


class DeferredWork(ItemFailure):
    """Worker confirmed this source is superseded; do not regenerate it alone."""

    def __init__(self, status: int, error_code: str, reason: str = "") -> None:
        self.status = status
        self.error_code = error_code
        self.reason = reason
        super().__init__(f"status={status} error={error_code} reason={reason}")


class GenerationError(Exception):
    """hermes 生成失敗：記日誌、跳下一筆，絕不外送任何內容。"""


class MediaError(Exception):
    """媒體尚未能完整、驗雜湊地保存到 local-node；本輪不得讓 Hermes 猜圖。"""


# --------------------------------------------------------------------------- #
# 日誌（JSON lines；不含 token、不含客人姓名與訊息內容）
# --------------------------------------------------------------------------- #
def log_event(event: str, **fields: object) -> None:
    record = {
        "ts": dt.datetime.now().isoformat(timespec="seconds"),
        "event": event,
        **fields,
    }
    line = json.dumps(record, ensure_ascii=False)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    try:
        print(line, flush=True)
    except OSError:
        pass


# --------------------------------------------------------------------------- #
# 熔斷檔
# --------------------------------------------------------------------------- #
def breaker_is_open() -> bool:
    return BREAKER_PATH.exists()


def trip_breaker(reason: str, detail: str = "") -> None:
    payload = {
        "opened_at": dt.datetime.now().isoformat(timespec="seconds"),
        "reason": reason,
        "detail": detail,
        "how_to_reset": "排除原因（多半是 token 輪替或雲端秘密不同步）後，刪掉本檔即可復役。",
    }
    try:
        BREAKER_PATH.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except OSError:
        pass
    log_event("circuit_open", reason=reason, detail=detail)


# --------------------------------------------------------------------------- #
# 執行鎖（抄 odin_sync 修正後寫法：O_CREAT|O_EXCL 原子建檔）
# --------------------------------------------------------------------------- #
def acquire_lock(lock_path: pathlib.Path, max_age_sec: int = LOCK_MAX_AGE_SEC) -> bool:
    """拿到鎖回 True；上一支還活著（鎖還新）回 False。

    建檔用 O_CREAT|O_EXCL，由作業系統保證「檢查與建立」是同一個不可分割的動作。
    先 exists() 再寫檔的舊寫法在同瞬間雙開時兩支都會自認拿到鎖，不可用。
    """
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        try:
            age = dt.datetime.now().timestamp() - lock_path.stat().st_mtime
        except OSError:
            # 鎖在我們查看的瞬間被別支移走了，讓對方去跑。
            return False
        if age < max_age_sec:
            return False
        # 鎖過期＝上一支多半被硬砍。移除後再爭一次，同樣走 O_EXCL，
        # 多支同時發現過期時仍只有一支搶得到。任何一步失敗都當「沒搶到」。
        try:
            lock_path.unlink()
        except OSError:
            return False
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except OSError:
            return False
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(f"pid={os.getpid()} started={dt.datetime.now().isoformat(timespec='seconds')}")
    return True


def release_lock(lock_path: pathlib.Path) -> None:
    try:
        lock_path.unlink(missing_ok=True)
    except OSError:
        pass


def heartbeat_lock(lock_path: pathlib.Path) -> None:
    try:
        os.utime(lock_path)
    except OSError:
        pass


# --------------------------------------------------------------------------- #
# 設定與憑證
# --------------------------------------------------------------------------- #
REQUIRED_CONFIG_KEYS = (
    "worker_base_url",
    "poll_interval_sec",
    "token_path",
    "hermes_exe",
    "hermes_timeout_sec",
    "http_timeout_sec",
    "knowledge_dir",
)


def load_config(path: pathlib.Path = None) -> dict:
    config_path = path or CONFIG_PATH
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise CircuitOpen("config_unreadable", f"{config_path.name}: {exc.__class__.__name__}")
    missing = [key for key in REQUIRED_CONFIG_KEYS if key not in config]
    if missing:
        raise CircuitOpen("config_incomplete", f"缺欄位: {', '.join(missing)}")
    base = str(config["worker_base_url"]).rstrip("/")
    parsed_base = urllib.parse.urlsplit(base)
    is_https = parsed_base.scheme == "https"
    is_pc2_loopback = (
        parsed_base.scheme == "http"
        and parsed_base.hostname == "127.0.0.1"
        and parsed_base.port is not None
    )
    if not (is_https or is_pc2_loopback):
        raise CircuitOpen(
            "config_bad_base_url",
            "worker_base_url 必須是 https 或 local-node 的 127.0.0.1 loopback",
        )
    config["worker_base_url"] = base
    return config


def load_token(config: dict) -> str:
    """token 檔缺失或解不開＝熔斷（不是重試類問題，重試只會空轉）。"""
    token_path = pathlib.Path(os.path.expandvars(str(config["token_path"])))
    if not token_path.exists():
        raise CircuitOpen("token_missing", f"找不到 {token_path}")
    try:
        return read_secret(token_path)
    except SecretLoadError as exc:
        raise CircuitOpen("token_unreadable", exc.__class__.__name__)


# --------------------------------------------------------------------------- #
# 知識檔：minsu/ 五份文件彙整成本目錄 AGENTS.md（hermes 以 CWD 自動注入）
# --------------------------------------------------------------------------- #
def _read_doc(path: pathlib.Path) -> str:
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "utf-8", "cp950"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _always_knowledge_docs(config: dict) -> list[pathlib.Path]:
    knowledge_dir = pathlib.Path(str(config["knowledge_dir"]))
    names = config.get("knowledge_always_files") or []
    docs = [knowledge_dir / str(name) for name in names]
    if not docs:
        qa_name = str(config.get("qa_file") or "")
        docs = [doc for doc in sorted(knowledge_dir.glob("*.md")) if doc.name != qa_name]
    if not docs:
        raise CircuitOpen("knowledge_missing", f"{knowledge_dir} 底下沒有任何 .md 知識文件")
    missing = [doc.name for doc in docs if not doc.is_file()]
    if missing:
        raise CircuitOpen("knowledge_incomplete", f"正本缺檔: {', '.join(missing)}")
    return docs


def ensure_knowledge_file(config: dict) -> pathlib.Path:
    knowledge_dir = pathlib.Path(str(config["knowledge_dir"]))
    docs = _always_knowledge_docs(config)
    newest_source = max(doc.stat().st_mtime for doc in docs)
    if AGENTS_PATH.exists():
        stat = AGENTS_PATH.stat()
        if stat.st_size > 0 and stat.st_mtime >= newest_source:
            return AGENTS_PATH
    parts = [
        "# AI小幫手執行知識（由 local-node 唯一正本自動編譯，勿手改）\n\n"
        f"唯一正本：`{knowledge_dir}`\n\n"
        "完整 63 題問答庫會依客人問題擷取相關段落加入本次 prompt，不在此重複注入。\n"
    ]
    for doc in docs:
        parts.append(f"\n\n## ===== 來源檔：{doc.name} =====\n\n")
        parts.append(_read_doc(doc).strip())
    content = "".join(parts) + "\n"
    tmp_path = AGENTS_PATH.with_suffix(".md.tmp")
    tmp_path.write_text(content, encoding="utf-8", newline="\n")
    os.replace(tmp_path, AGENTS_PATH)
    log_event(
        "knowledge_rebuilt",
        files=len(docs),
        chars=len(content),
        over_injection_warn=len(content) > KNOWLEDGE_WARN_CHARS,
    )
    return AGENTS_PATH


def _qa_sections(text: str) -> tuple[str, dict[int, str]]:
    matches = list(re.finditer(r"(?m)^### Q(\d+)\.", text))
    if not matches:
        return "", {}
    preamble = text[: matches[0].start()].strip()
    sections: dict[int, str] = {}
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        number = int(match.group(1))
        if 1 <= number <= 63:
            sections[number] = text[match.start():end].strip()
    return preamble, sections


def _compact_search_text(value: str) -> str:
    return "".join(re.findall(r"[0-9a-z\u4e00-\u9fff]+", value.lower()))


def _occupancy_adjustment_kind(value: str) -> str:
    """Route pricing evidence, not a decision to add rooms/beds or charge money."""
    other_adjustment = False
    number = r"[0-9一二三四五六七八九十百兩幾]+"
    people_pattern = r"加人|人數|(?:多|加|增加|再加)" + number + r"(?:個人|個大人|人|位(?:大人)?)"
    for clause in re.split(r"[，,、；;。\n！？!?]|另外|還有|以及|及", value):
        query = _compact_search_text(clause)
        # A counted 'bed' of bedding is not an extra sleeping bed.
        bedding = r"(?:棉被|被子|被套|床單|床罩|枕頭|毛毯|棉毯|寢具)"
        if re.search(bedding, query):
            other_adjustment = True
            query = re.sub(r"(?:" + number + r")?(?:張|床|條|件)?" + bedding, "", query)
        room_change = bool(re.search(r"增房|加房|增加房(?:間|型)?|增開房(?:間|型)?|調整房型", query))
        bed_change = bool(re.search(
            r"加床(?!單|罩|架)|(?:加|增加|再加)(?:單人床|床墊)|"
            r"(?:多|加|增加|再加|額外)" + number + r"(?:張)?(?:單人)?床(?!單|罩|架|被)",
            query,
        ))
        people_change = bool(re.search(people_pattern, query))
        if room_change or bed_change:
            return "lodging"
        if people_change:
            meal = bool(re.search(r"早餐|午餐|晚餐|餐飲|餐點|套餐|烤肉|燒肉|一泊二食", query))
            explicit_occupancy = bool(re.search(
                r"(?:入住|住宿|包棟|房客)(?:想|要|再|如果|的|有|會)?(?:" + people_pattern + r")",
                query,
            ))
            if not meal or explicit_occupancy:
                return "lodging"
            other_adjustment = True
    return "other" if other_adjustment else ""


def select_relevant_knowledge(config: dict, guest_text: str) -> str:
    knowledge_dir = pathlib.Path(str(config["knowledge_dir"]))
    qa_name = str(config.get("qa_file") or "民宿小幫手標準問答庫_v3_業主終確_20260720.md")
    qa_path = knowledge_dir / qa_name
    if not qa_path.is_file():
        raise GenerationError(f"標準問答庫缺失: {qa_name}")
    preamble, sections = _qa_sections(_read_doc(qa_path))
    if not sections:
        raise GenerationError("標準問答庫無法解析 Q1～Q63")

    query = _compact_search_text(guest_text)
    occupancy_kind = _occupancy_adjustment_kind(guest_text)
    # Q10 explains changing rooms; Q26 explains adding beds without rooms.
    # Keep the pair ahead of the six-section cap even for multi-topic guests.
    selected: list[int] = []
    if occupancy_kind == "lodging":
        selected = [number for number in (10, 26) if number in sections]
    for keyword, numbers in QA_TOPIC_MAP.items():
        if occupancy_kind == "other" and keyword in ("人數", "加人", "加床"):
            continue
        if _compact_search_text(keyword) in query:
            for number in numbers:
                if occupancy_kind == "other" and number in (10, 26):
                    continue
                if number in sections and number not in selected:
                    selected.append(number)

    if not selected:
        query_units = {query[i:i + 2] for i in range(max(0, len(query) - 1))}
        scored: list[tuple[int, int]] = []
        for number, section in sections.items():
            if occupancy_kind == "other" and number in (10, 26):
                continue
            heading = section.splitlines()[0]
            normalized = _compact_search_text(heading)
            units = {normalized[i:i + 2] for i in range(max(0, len(normalized) - 1))}
            scored.append((len(query_units & units), number))
        selected = [number for score, number in sorted(scored, reverse=True)[:3] if score > 0]

    if not selected:
        return "（標準問答庫未找到可可靠對應的題目；不得猜測，請走轉管家話術。）"

    include_preamble = any(
        _compact_search_text(marker) in query
        for marker in ("價格", "房價", "報價", "包棟", "房型", "館別", "幾人", "多少錢")
    )
    if "夜衝" in query:
        # Q57 明定夜衝實際金額轉管家，不得用價目表自行套算 5 折。
        include_preamble = False
    parts: list[str] = []
    if include_preamble:
        parts.append(preamble)
    parts.extend(sections[number] for number in selected[:6])
    context = "\n\n".join(parts).strip()
    if len(context) > QA_CONTEXT_MAX_CHARS:
        context = context[:QA_CONTEXT_MAX_CHARS] + "\n（本題知識摘錄達上限；不得自行補齊截斷內容。）"
    return context


# --------------------------------------------------------------------------- #
# HTTP（stdlib urllib；status 與 body 一起交回，200 不代表成功）
# --------------------------------------------------------------------------- #
class TransportError(Exception):
    """連不上／逾時／非 HTTP 回應。"""


def http_json(
    method: str,
    url: str,
    token: str,
    payload: dict | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict | None]:
    headers = {"x-bridge-token": token, "user-agent": USER_AGENT}
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["content-type"] = "application/json"
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = response.status
            raw = response.read()
    except urllib.error.HTTPError as exc:
        status = exc.code
        try:
            raw = exc.read()
        except OSError:
            raw = b""
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise TransportError(f"{exc.__class__.__name__}: {exc}") from exc
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        parsed = None
    if not isinstance(parsed, dict):
        parsed = None
    return status, parsed


def http_bytes(url: str, token: str, timeout: float = 30.0) -> tuple[int, bytes]:
    request = urllib.request.Request(
        url,
        headers={"x-bridge-token": token, "user-agent": USER_AGENT},
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read()
        except OSError:
            raw = b""
        return exc.code, raw
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise TransportError(f"{exc.__class__.__name__}: {exc}") from exc


def http_public_bytes(url: str, timeout: float = 30.0) -> tuple[int, bytes]:
    """下載不需憑證的公開素材；不帶 bridge token，避免憑證外洩到第三方。"""
    request = urllib.request.Request(url, headers={"user-agent": USER_AGENT}, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read(STICKER_PREVIEW_MAX_BYTES + 1)
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read(STICKER_PREVIEW_MAX_BYTES + 1)
        except OSError:
            raw = b""
        return exc.code, raw
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise TransportError(f"{exc.__class__.__name__}: {exc}") from exc


def _media_extension(mime_type: str) -> str:
    return {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
        "image/webp": ".webp",
    }.get(mime_type.lower(), ".img")


def download_media_reference(config: dict, token: str, message_id: str, media: dict) -> pathlib.Path:
    safe_id = re.sub(r"[^0-9A-Za-z_-]", "_", message_id)[:180]
    if not safe_id:
        raise MediaError("media_id_invalid")
    try:
        chunk_count = int(media["chunk_count"])
        byte_length = int(media["byte_length"])
        expected_sha = str(media["sha256"]).lower()
        mime_type = str(media["mime_type"])
        download_path = str(media["download_path"])
    except (KeyError, TypeError, ValueError) as exc:
        raise MediaError(f"media_manifest_invalid:{exc.__class__.__name__}") from exc
    if chunk_count < 1 or chunk_count > 100 or byte_length < 1 or byte_length > 10 * 1024 * 1024:
        raise MediaError("media_manifest_bounds_invalid")
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
        raise MediaError("media_manifest_sha_invalid")
    if not download_path.startswith("/there/bridge/media/"):
        raise MediaError("media_manifest_path_invalid")

    archive_dir = pathlib.Path(str(config.get("media_archive_dir") or MEDIA_ARCHIVE_DIR))
    archive_dir.mkdir(parents=True, exist_ok=True)
    final_path = archive_dir / f"{safe_id}{_media_extension(mime_type)}"
    if final_path.is_file() and final_path.stat().st_size == byte_length:
        if hashlib.sha256(final_path.read_bytes()).hexdigest() == expected_sha:
            return final_path

    content = bytearray()
    for part in range(chunk_count):
        separator = "&" if "?" in download_path else "?"
        url = f"{config['worker_base_url']}{download_path}{separator}part={part}"
        try:
            status, raw = http_bytes(url, token, timeout=float(config["http_timeout_sec"]))
        except TransportError as exc:
            raise MediaError(f"media_transport:{exc}") from exc
        if status in (401, 403):
            raise CircuitOpen("unauthorized", f"media status={status}")
        if status != 200:
            raise MediaError(f"media_part_http_{status}:part={part}")
        content.extend(raw)
        if len(content) > byte_length:
            raise MediaError("media_download_oversize")
    if len(content) != byte_length:
        raise MediaError(f"media_length_mismatch:{len(content)}!={byte_length}")
    if hashlib.sha256(content).hexdigest() != expected_sha:
        raise MediaError("media_sha256_mismatch")

    temp_path = final_path.with_suffix(final_path.suffix + ".tmp")
    temp_path.write_bytes(content)
    os.replace(temp_path, final_path)
    log_event("media_archived", id=message_id, bytes=byte_length, mime=mime_type)
    return final_path


def download_sticker_preview(config: dict, sticker_id: str) -> pathlib.Path:
    """下載 LINE OA Manager 實際顯示的貼圖預覽，供AI小幫手 vision 判讀。"""
    normalized_id = str(sticker_id or "").strip()
    if not re.fullmatch(r"[0-9]{1,20}", normalized_id):
        raise MediaError("sticker_id_invalid")
    archive_dir = pathlib.Path(str(config.get("media_archive_dir") or MEDIA_ARCHIVE_DIR))
    archive_dir.mkdir(parents=True, exist_ok=True)
    final_path = archive_dir / f"sticker_{normalized_id}.png"
    if final_path.is_file():
        existing = final_path.read_bytes()
        if existing.startswith(b"\x89PNG\r\n\x1a\n") and len(existing) <= STICKER_PREVIEW_MAX_BYTES:
            return final_path

    url = f"{STICKER_PREVIEW_BASE}/{normalized_id}/ANDROID/sticker.png"
    try:
        status, raw = http_public_bytes(url, timeout=float(config["http_timeout_sec"]))
    except TransportError as exc:
        raise MediaError(f"sticker_transport:{exc}") from exc
    if status != 200:
        raise MediaError(f"sticker_preview_http_{status}")
    if not raw or len(raw) > STICKER_PREVIEW_MAX_BYTES:
        raise MediaError("sticker_preview_size_invalid")
    if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise MediaError("sticker_preview_not_png")
    temp_path = final_path.with_suffix(".png.tmp")
    temp_path.write_bytes(raw)
    os.replace(temp_path, final_path)
    log_event("sticker_archived", sticker_id=normalized_id, bytes=len(raw))
    return final_path


def find_local_media(config: dict, message_id: str) -> pathlib.Path | None:
    """Find media already captured from LINE OA before consulting Cloudflare."""
    normalized = str(message_id or "").strip()
    if not normalized:
        return None
    safe_id = re.sub(r"[^A-Za-z0-9_.-]", "_", normalized)[:180]
    if not safe_id:
        return None
    archive_dir = pathlib.Path(str(config.get("media_archive_dir") or MEDIA_ARCHIVE_DIR))
    if not archive_dir.is_dir():
        return None
    allowed_suffixes = {
        ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif",
        ".mp4", ".m4a", ".mp3", ".pdf", ".img", ".video", ".audio", ".bin",
    }
    for candidate in sorted(archive_dir.glob(f"{safe_id}.*")):
        if ".part." in candidate.name or candidate.suffix.lower() not in allowed_suffixes:
            continue
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate
    return None


def prepare_item_media(config: dict, token: str, item: dict) -> list[pathlib.Path]:
    paths: list[pathlib.Path] = []

    # The current message is authoritative: if the guest sent an image and
    # that image is unavailable, do not ask Hermes to guess what it contains.
    if item.get("message_type") == "image":
        item_id = str(item.get("id") or "").strip()
        path = find_local_media(config, item_id)
        if path is None:
            media = item.get("media")
            if not isinstance(media, dict):
                raise MediaError(f"image_not_ready:{item.get('id') or '(missing)'}")
            path = download_media_reference(config, token, item_id, media)
        item["_local_media_path"] = str(path)
        paths.append(path)

    # LINE Messaging API 不提供貼圖原圖下載，但 OA Manager 會以 stickerId 顯示預覽。
    # 沒有可判讀預覽就 fail closed，絕不讓 Hermes 對著純「[貼圖]」猜或回罐頭話。
    if item.get("message_type") == "sticker":
        sticker = item.get("sticker")
        if not isinstance(sticker, dict):
            raise MediaError(f"sticker_not_ready:{item.get('id') or '(missing)'}")
        sticker_id = str(sticker.get("sticker_id") or "").strip()
        if not sticker_id:
            raise MediaError(f"sticker_not_ready:{item.get('id') or '(missing)'}")
        path = download_sticker_preview(config, sticker_id)
        item["_local_media_path"] = str(path)
        paths.append(path)

    # A newer guest message can arrive while the reply to an earlier one is
    # being generated.  Every still-unanswered image/sticker in that chat is
    # authoritative context, so prepare it with the same fail-closed rule as
    # the newest message instead of treating it as optional history.
    unanswered = item.get("unanswered_messages") or []
    if isinstance(unanswered, list):
        for entry in unanswered:
            if not isinstance(entry, dict) or str(entry.get("id") or "") == str(item.get("id") or ""):
                continue
            message_type = str(entry.get("message_type") or "")
            message_id = str(entry.get("id") or "").strip()
            if message_type == "image":
                path = find_local_media(config, message_id)
                if path is None:
                    media = entry.get("media")
                    if not isinstance(media, dict):
                        raise MediaError(f"unanswered_image_not_ready:{message_id or '(missing)'}")
                    path = download_media_reference(config, token, message_id, media)
                entry["_local_media_path"] = str(path)
                paths.append(path)
            elif message_type == "sticker":
                sticker = entry.get("sticker")
                if not isinstance(sticker, dict):
                    raise MediaError(f"unanswered_sticker_not_ready:{message_id or '(missing)'}")
                sticker_id = str(sticker.get("sticker_id") or "").strip()
                if not sticker_id:
                    raise MediaError(f"unanswered_sticker_not_ready:{message_id or '(missing)'}")
                path = download_sticker_preview(config, sticker_id)
                entry["_local_media_path"] = str(path)
                paths.append(path)

    # Historical images are context only. Legacy inbox rows can legitimately
    # pre-date media archiving, so a missing/corrupt historical image must not
    # block a newer text message from reaching Hermes. Keep an explicit marker
    # in the prompt so Hermes knows that it has not actually seen that image.
    history = item.get("history") or []
    if not isinstance(history, list):
        return paths
    for entry in history:
        if not isinstance(entry, dict):
            continue
        if entry.get("message_type") != "image":
            continue
        history_id = str(entry.get("id") or "").strip()
        path = find_local_media(config, history_id)
        if path is None:
            media = entry.get("media")
            if not isinstance(media, dict):
                entry["_media_unavailable"] = True
                log_event(
                    "history_media_unavailable",
                    id=str(item.get("id") or ""),
                    history_id=history_id,
                    reason="manifest_missing",
                )
                continue
            try:
                path = download_media_reference(config, token, history_id, media)
            except MediaError as exc:
                entry["_media_unavailable"] = True
                log_event(
                    "history_media_unavailable",
                    id=str(item.get("id") or ""),
                    history_id=history_id,
                    reason=str(exc)[:160],
                )
                continue
        entry["_local_media_path"] = str(path)
        paths.append(path)
    return paths


def _check_unauthorized(status: int, body: dict | None, where: str) -> None:
    body_error = (body or {}).get("error")
    if status in (401, 403) or body_error == "unauthorized":
        raise CircuitOpen("unauthorized", f"{where} status={status} error={body_error}")


PENDING_RETRY_DELAYS_SEC = (2, 5)
MEDIA_SYNC_TRACKING_MAX = 5000
_MEDIA_SYNCED_IDS: set[str] = set()


def _is_retriable_pending_failure(status: int, body: dict | None) -> bool:
    return status == 503 or bool(body and body.get("retriable") is True)


def fetch_pending(config: dict, token: str) -> list[dict]:
    url = f"{config['worker_base_url']}/there/bridge/pending"
    failures: list[str] = []
    last_failure_kind = "status"
    max_attempts = len(PENDING_RETRY_DELAYS_SEC) + 1
    for attempt in range(1, max_attempts + 1):
        try:
            status, body = http_json(
                "GET", url, token, timeout=float(config["http_timeout_sec"])
            )
        except TransportError as exc:
            last_failure_kind = "transport"
            failures.append(f"attempt={attempt} transport={exc}")
            if attempt < max_attempts:
                time.sleep(PENDING_RETRY_DELAYS_SEC[attempt - 1])
                continue
            break
        _check_unauthorized(status, body, "pending")
        if status == 200 and body is not None and body.get("ok") is True:
            items = body.get("items")
            if isinstance(items, list):
                sync_ready_media(config, token, body.get("media_sync"))
                return items
            raise RoundFailure("status=200 ok=true 但 items 不是陣列")
        summary = "non-json-body" if body is None else f"ok={body.get('ok')} error={body.get('error')}"
        if not _is_retriable_pending_failure(status, body):
            raise RoundFailure(f"status={status} {summary}")
        last_failure_kind = "status"
        failures.append(f"attempt={attempt} status={status} {summary}")
        if attempt < max_attempts:
            time.sleep(PENDING_RETRY_DELAYS_SEC[attempt - 1])
    raise RoundFailure(f"{last_failure_kind}_pending_retries_exhausted retries={len(failures) - 1} last={failures[-1]}")


def sync_ready_media(config: dict, token: str, raw_items: object) -> None:
    if not isinstance(raw_items, list):
        return
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        message_id = str(item.get("id") or "").strip()
        media = item.get("media")
        if not message_id or not isinstance(media, dict):
            continue
        if message_id in _MEDIA_SYNCED_IDS:
            continue
        try:
            download_media_reference(config, token, message_id, media)
        except CircuitOpen:
            raise
        except MediaError as exc:
            log_event("media_sync_failed", id=message_id, error=str(exc)[:160])
            continue
        _MEDIA_SYNCED_IDS.add(message_id)
        if len(_MEDIA_SYNCED_IDS) > MEDIA_SYNC_TRACKING_MAX:
            _MEDIA_SYNCED_IDS.clear()
            _MEDIA_SYNCED_IDS.add(message_id)


def post_reply(config: dict, token: str, item_id: str, reply: str) -> dict:
    url = f"{config['worker_base_url']}/there/bridge/reply"
    try:
        status, body = http_json(
            "POST",
            url,
            token,
            payload={"id": item_id, "reply": reply},
            timeout=float(config["http_timeout_sec"]),
        )
    except TransportError as exc:
        raise ItemFailure(f"transport: {exc}")
    _check_unauthorized(status, body, "reply")
    # Only explicit, structured Worker decisions are terminal for this source.
    # In particular, paused (409), missing freshness (503), transport failures,
    # and unknown/malformed responses must retain their existing retry policy.
    if status == 409 and isinstance(body, dict) and body.get("ok") is False:
        error_code = body.get("error")
        reason = body.get("reason")
        if error_code == "already_replied":
            raise DeferredWork(status, error_code)
        if error_code == "stale_conversation" and reason in (
            "guest_followup_after_inbound", "oa_replied_after_inbound"
        ):
            raise DeferredWork(status, error_code, reason)
    if status == 200 and body is not None and body.get("ok") is True:
        if body.get("sent") is True:
            return body
        # Review-first is a successful hand-off: the Worker stored the Hermes
        # draft for owner approval and deliberately did not send it to LINE.
        # Require both review markers so an ambiguous sent=false still fails.
        review_item_id = body.get("review_item_id")
        if (
            body.get("sent") is False
            and body.get("blocked") is True
            and isinstance(review_item_id, str)
            and review_item_id.strip()
        ):
            return body
    summary = "non-json-body" if body is None else f"ok={body.get('ok')} error={body.get('error')}"
    raise ItemFailure(f"status={status} {summary}")


# --------------------------------------------------------------------------- #
# prompt 組裝與 hermes 生成
# --------------------------------------------------------------------------- #
PROMPT_HEADER = (
    "你是民宿的客服小幫手，正在回覆 LINE 上的客人。"
    "依你載入的民宿知識與人格設定作答。\n"
    "輸出規則：只輸出要傳給客人的訊息文字本身——不要前言、不要標題、"
    "不要角色標記、不要引號、不要解釋。\n"
    "知識庫裡查不到的事實不要編造；需要確認的就說會確認後再回覆。\n"
    "若最新訊息是貼圖，必須先看貼圖畫面並依其表情、文字與對話脈絡判斷意涵再回覆；"
    "禁止說收到貼圖、看不到貼圖、請客人打字或傳文字。\n"
)


def build_prompt(config: dict, item: dict) -> str:
    guest_text = str(item.get("text") or "").strip()
    if len(guest_text) > GUEST_TEXT_CAP:
        guest_text = guest_text[:GUEST_TEXT_CAP] + "…（訊息過長已截斷）"

    booking = item.get("booking_context") or {}
    if booking:
        booking_json = json.dumps(booking, ensure_ascii=False, sort_keys=True)
        if len(booking_json) > BOOKING_JSON_CAP:
            booking_json = booking_json[:BOOKING_JSON_CAP] + "…（截斷）"
    else:
        booking_json = "（無）"

    unanswered = item.get("unanswered_messages") or []
    unanswered_texts: list[str] = []
    if isinstance(unanswered, list):
        unanswered_texts = [
            str(entry.get("text") or "").strip()
            for entry in unanswered
            if isinstance(entry, dict) and str(entry.get("text") or "").strip()
        ]
    knowledge_query = "\n".join(unanswered_texts) or guest_text
    knowledge = select_relevant_knowledge(config, knowledge_query)
    current_media = str(item.get("_local_media_path") or "").strip()
    pending_lines: list[str] = []
    if isinstance(unanswered, list):
        for index, entry in enumerate(unanswered, start=1):
            if not isinstance(entry, dict):
                continue
            text = str(entry.get("text") or "").strip() or "[非文字訊息]"
            media_path = str(entry.get("_local_media_path") or "").strip()
            if media_path:
                text += f"（附件：{media_path}）"
            pending_lines.append(f"{index}. {entry.get('at') or '時間未知'}｜{text}")
    pending_block = "\n".join(pending_lines) if pending_lines else f"1. {guest_text}"
    tail = (
        "\n【本輪仍未回答的客訊（舊到新）】\n"
        f"{pending_block}\n"
        "【本輪合併規則】若後續訊息只是催問、重複或補充同一題，只回一個整合答案，不要逐句重複；"
        "若後續訊息提出不同問題，必須在同一則回覆中把每一題都回答，可分段或條列，不能只答最後一題。\n"
        f"{str(item.get('_line_ai_followup_context') or '')[:6600]}\n"
        f"【客人最新訊息】\n{guest_text}\n"
    )
    if current_media:
        media_label = "客人貼圖附件" if item.get("message_type") == "sticker" else "客人圖片附件"
        tail += f"{media_label}：{current_media}\n"
    head = (
        f"{PROMPT_HEADER}\n【本題標準問答庫摘錄】\n{knowledge}\n"
        f"【訂房脈絡】\n{booking_json}\n"
    )

    budget = PROMPT_BUDGET_CHARS - len(head) - len(tail) - 32
    history_lines: list[str] = []
    history = item.get("history") or []
    if isinstance(history, list):
        for entry in reversed(history[-HISTORY_MAX_TURNS:]):
            role = str((entry or {}).get("role_label") or "").strip()
            if not role:
                role = "客人" if (entry or {}).get("role") == "user" else "民宿先前回覆"
            text = str((entry or {}).get("text") or "").strip()
            media_path = str((entry or {}).get("_local_media_path") or "").strip()
            media_unavailable = bool((entry or {}).get("_media_unavailable"))
            if not text:
                text = "[圖片]" if media_path else ""
            if media_unavailable:
                text = (text or "[圖片]") + "（歷史圖片未封存，無法判讀內容）"
            if not text:
                continue
            if media_path:
                text += f"（圖片附件：{media_path}）"
            line = f"{role}：{text}"
            if len(line) + 1 > budget:
                break
            history_lines.append(line)
            budget -= len(line) + 1
    history_lines.reverse()
    history_block = "\n".join(history_lines) if history_lines else "（無）"
    media_paths = [current_media] if current_media else []
    if isinstance(unanswered, list):
        media_paths.extend(
            str((entry or {}).get("_local_media_path") or "").strip()
            for entry in unanswered
            if isinstance(entry, dict) and (entry or {}).get("_local_media_path")
        )
    if isinstance(history, list):
        media_paths.extend(
            str((entry or {}).get("_local_media_path") or "").strip()
            for entry in history
            if isinstance(entry, dict) and (entry or {}).get("_local_media_path")
        )
    vision_block = ""
    if media_paths:
        unique_paths = list(dict.fromkeys(media_paths))
        vision_block = (
            "\n【必看圖片／貼圖附件】\n- " + "\n- ".join(unique_paths) +
            "\n回答前必須使用 vision_analyze 逐張查看；一般圖片看不清楚就轉管家，不得猜測；"
            "貼圖則依畫面與對話脈絡判斷意涵，不得只說收到貼圖或請客人改傳文字。\n"
        )
    return f"{head}\n【對話歷史（舊到新）】\n{history_block}\n{vision_block}{tail}"


def call_hermes(config: dict, prompt: str, needs_vision: bool = False) -> subprocess.CompletedProcess:
    """-z 一次性；有圖片時才開 vision，cwd=本目錄讓 AGENTS.md 注入。"""
    command = [
        str(config["hermes_exe"]),
        "-z",
        prompt,
        "-t",
        "todo,vision" if needs_vision else "todo",
        "--usage-file",
        str(USAGE_PATH),
    ]
    env = {**os.environ, "PYTHONUTF8": "1"}
    return subprocess.run(
        command,
        cwd=str(BRIDGE_DIR),
        capture_output=True,
        timeout=float(config["hermes_timeout_sec"]),
        env=env,
    )


def generate_reply(config: dict, item: dict) -> str:
    prompt = build_prompt(config, item)
    if len(prompt) > PROMPT_BUDGET_CHARS + 2000:
        raise GenerationError(f"prompt 超出安全預算（{len(prompt)} 字）")
    try:
        needs_vision = bool(item.get("_local_media_path")) or any(
            isinstance(entry, dict) and entry.get("_local_media_path")
            for entry in ((item.get("history") or []) + (item.get("unanswered_messages") or []))
        )
        proc = call_hermes(config, prompt, needs_vision=needs_vision)
    except subprocess.TimeoutExpired:
        raise GenerationError(f"hermes 逾時（>{config['hermes_timeout_sec']}s）已砍")
    except OSError as exc:
        raise GenerationError(f"hermes 起不來: {exc.__class__.__name__}")
    reply = (proc.stdout or b"").decode("utf-8", errors="replace").strip()
    if proc.returncode != 0 or not reply:
        stderr_head = (proc.stderr or b"").decode("utf-8", errors="replace").strip()[:300]
        raise GenerationError(
            f"hermes rc={proc.returncode} 空回覆={not reply} stderr={stderr_head or '（無）'}"
        )
    if item.get("message_type") == "sticker":
        compact = re.sub(r"\s+", "", reply)
        forbidden = (
            r"收到(?:了|您的|你傳的|這個|這張|這則)?貼圖",
            r"(?:看不到|無法看到|無法判斷|無法辨識).*貼圖",
            r"(?:直接|再|可以).*?(?:打字|傳文字|文字告訴)",
        )
        if any(re.search(pattern, compact) for pattern in forbidden):
            raise GenerationError("sticker_generic_ack_blocked")
    return reply


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
# 一則訊息可能永遠過不了守門（例如內容長得像門碼）或永遠推不出去。雲端會把它
# 留在待處理狀態，所以下一輪還會被拉出來。沒有退避的話，同一則會每 20 秒重新
# 叫一次模型——每分鐘三次、無限循環、而且沒有人會發現。這正是「安靜地燒錢」。
# 退避採指數延長並設上限；達上限就徹底放棄該筆並通知，不再耗任何額度。
_ITEM_ATTEMPTS: dict[str, int] = {}
_ITEM_NEXT_TRY: dict[str, float] = {}
_ITEM_DEFERRED: dict[str, tuple[str, str]] = {}
ITEM_MAX_ATTEMPTS = 5
ITEM_BACKOFF_SEC = (60, 300, 900, 3600)
ITEM_TRACKING_MAX = 10000


def _should_skip(item_id: str) -> bool:
    if item_id in _ITEM_DEFERRED:
        return True
    attempts = _ITEM_ATTEMPTS.get(item_id, 0)
    if attempts >= ITEM_MAX_ATTEMPTS:
        return True
    return time.time() < _ITEM_NEXT_TRY.get(item_id, 0.0)


def _note_failure(item_id: str, reason: str) -> None:
    attempts = _ITEM_ATTEMPTS.get(item_id, 0) + 1
    _ITEM_ATTEMPTS[item_id] = attempts
    while len(_ITEM_ATTEMPTS) > ITEM_TRACKING_MAX:
        oldest = next(iter(_ITEM_ATTEMPTS))
        _ITEM_ATTEMPTS.pop(oldest, None)
        _ITEM_NEXT_TRY.pop(oldest, None)
    if attempts >= ITEM_MAX_ATTEMPTS:
        # 放棄＝不再生成。它仍留在雲端待處理，由人處理，但不再燒額度。
        _ITEM_NEXT_TRY.pop(item_id, None)
        log_event("item_given_up", id=item_id, attempts=attempts, reason=reason)
        return
    delay = ITEM_BACKOFF_SEC[min(attempts - 1, len(ITEM_BACKOFF_SEC) - 1)]
    _ITEM_NEXT_TRY[item_id] = time.time() + delay
    log_event("item_backoff", id=item_id, attempts=attempts, next_in_sec=delay, reason=reason)


def reset_item_backoff() -> None:
    """清空退避狀態。給測試與重啟用——狀態只活在記憶體，重啟本來就會清，
    但測試在同一個行程裡連跑多條，沒有這個入口就會互相污染。"""
    _ITEM_ATTEMPTS.clear()
    _ITEM_NEXT_TRY.clear()
    _ITEM_DEFERRED.clear()


def _note_success(item_id: str) -> None:
    _ITEM_ATTEMPTS.pop(item_id, None)
    _ITEM_NEXT_TRY.pop(item_id, None)
    _ITEM_DEFERRED.pop(item_id, None)


def _note_deferred(item_id: str, outcome: DeferredWork) -> None:
    # This is process-local suppression, not a delivery receipt or a DB change.
    # Leave A in the durable inbox so newer B can still bundle A as context. If
    # B was already handled before late A arrived, reconciliation remains needed;
    # the poller must not reopen B or pretend that A has been answered.
    _ITEM_ATTEMPTS.pop(item_id, None)
    _ITEM_NEXT_TRY.pop(item_id, None)
    _ITEM_DEFERRED[item_id] = (outcome.error_code, outcome.reason)
    while len(_ITEM_DEFERRED) > ITEM_TRACKING_MAX:
        _ITEM_DEFERRED.pop(next(iter(_ITEM_DEFERRED)))
    log_event(
        "item_deferred",
        id=item_id,
        status=outcome.status,
        error=outcome.error_code,
        reason=outcome.reason,
        sent=False,
        reconciliation_required=outcome.reason == "guest_followup_after_inbound",
        scope="current_process",
    )


def process_item(config: dict, token: str, item: dict) -> bool:
    item_id = str(item.get("id") or "").strip()
    guest_text = str(item.get("text") or "")
    if not item_id or not guest_text.strip():
        log_event("item_skipped_invalid", id=item_id or "(空)", text_len=len(guest_text))
        return False
    if _should_skip(item_id):
        # 退避中或已放棄：連模型都不叫，這才是省額度的重點。
        return False
    started = time.time()
    try:
        prepare_item_media(config, token, item)
    except MediaError as exc:
        log_event("media_fetch_failed", id=item_id, error=str(exc))
        _note_failure(item_id, "media_fetch_failed")
        return False
    try:
        reply = generate_reply(config, item)
    except GenerationError as exc:
        # 生成失敗：記日誌、跳下一筆。錯誤內容絕不外送。
        log_event("generate_failed", id=item_id, error=str(exc))
        _note_failure(item_id, "generate_failed")
        return False
    try:
        outcome = post_reply(config, token, item_id, reply)
    except DeferredWork as exc:
        _note_deferred(item_id, exc)
        return False
    except ItemFailure as exc:
        log_event("reply_rejected", id=item_id, error=str(exc), reply_len=len(reply))
        _note_failure(item_id, "reply_rejected")
        return False
    event = "review_drafted" if outcome.get("sent") is False else "replied"
    log_event(
        event,
        id=item_id,
        text_len=len(guest_text),
        reply_len=len(reply),
        seconds=round(time.time() - started, 1),
    )
    _note_success(item_id)
    return True


def run_round(config: dict, token: str) -> None:
    try:
        items = fetch_pending(config, token)
    except RoundFailure as exc:
        log_event("pending_fetch_failed", error=str(exc))
        return
    if not items:
        return  # 空則靜默（契約）
    log_event("round_start", items=len(items))
    for item in items:
        heartbeat_lock(LOCK_PATH)
        process_item(config, token, item)


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="AI小幫手拉取橋接輪詢器（local-node）")
    parser.add_argument("--once", action="store_true", help="只跑一輪就收（冒煙用）")
    parser.add_argument(
        "--build-knowledge",
        action="store_true",
        help="只重建 AGENTS.md 知識檔就收，不碰網路",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    try:
        config = load_config()
        if args.build_knowledge:
            path = ensure_knowledge_file(config)
            log_event("knowledge_only_done", path=str(path), chars=path.stat().st_size)
            return 0
        if breaker_is_open():
            log_event("breaker_still_open", path=str(BREAKER_PATH))
            return 3
        if not acquire_lock(LOCK_PATH):
            log_event("lock_busy", path=str(LOCK_PATH))
            return EXIT_LOCK_BUSY
        try:
            token = load_token(config)
            ensure_knowledge_file(config)
            log_event("poller_start", once=args.once, interval=config["poll_interval_sec"])
            while True:
                heartbeat_lock(LOCK_PATH)
                run_round(config, token)
                if args.once:
                    return 0
                time.sleep(float(config["poll_interval_sec"]))
        finally:
            release_lock(LOCK_PATH)
    except CircuitOpen as exc:
        trip_breaker(exc.reason, exc.detail)
        return 2
    except KeyboardInterrupt:
        log_event("poller_interrupted")
        return 0


if __name__ == "__main__":
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
