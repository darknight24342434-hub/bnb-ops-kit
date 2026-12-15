# Minsu Ops Hub — Open-Source B&B Operations & LINE AI Concierge

An open-source, self-hostable operations hub designed for small guesthouses, villas, and bed-and-breakfasts (民宿). It connects **LINE Official Account** customer messaging, **human-in-the-loop AI reply drafting**, **PMS booking synchronization** (e.g. OwlNest), **cleaning dispatches**, **shadow-ledger freshness checks**, and **operational alerts** around a single source of truth.

> **Design Philosophy:** Never let an AI bot silently send unverified promises or duplicate replies to guests. The Worker acts as the single sending gate (fail-closed pause, allowlist, freshness verification, and owner approval console), while local bridges only draft text and sync data.

---

## Architecture

```text
                       +-----------------------------------------------+
  LINE Guests  ------->|  Cloudflare Worker (Hono + TypeScript + D1)   |
  Owner Console <----->|  worker/                                      |
                       |  - LINE webhook & signature verification      |
                       |  - Fail-closed reply gate & approval queue    |
                       |  - Bookings, calendar, availability, cleaning |
                       |  - Check-in reminders & notification log      |
                       +------+----------------------+-----------------+
                              | Pull (outbound only) | Import / Shadow Sync
        +---------------------+-------+      +-------+---------------------+
        v                             v      v                             v
+-----------------------+   +-----------------------+   +-----------------------+
| bridges/              |   | booking_sync/         |   | patrol/               |
| - agent_bridge/       |   | - Read-only PMS sync  |   | - LINE OA tab guard   |
| - ai_poller/          |   | - Order -> XLSX check |   | - Local SQLite ledger |
| Pulls pending msgs,   |   | - Safe upload gate    |   | - Shadow import to D1 |
| compiles knowledge/,  |   +-----------------------+   +-----------------------+
| submits drafts only   |
+-----------------------+   +-----------------------+   +-----------------------+
                            | notify/               |   | ops/                  |
                            | - Telegram / ntfy /   |   | - Online SQLite backup|
                            |   Webhook alerts      |   | - Pre-publish scanner |
                            +-----------------------+   +-----------------------+
```

---

## Repository Layout

| Path | Description |
|---|---|
| `worker/` | Cloudflare Worker (Hono + TypeScript) + D1 SQL migrations (`migrations/`) + Vitest test suite (`test/`). Core webhook, owner approval console, calendar, bookings, cleaning dispatch, and notification engine. |
| `bridges/agent_bridge/` | Pull-based AI drafting bridge (`poller.py`) with atomic file lock, circuit breaker, knowledge compilation, and cross-platform `secret_loader.py` (reads env vars or local secret files). |
| `bridges/ai_poller/` | Ephemeral CLI-based reply drafter (`ai_poller.py`, `model_process.py`, `reply.schema.json`) enforcing JSON schema output and payment red-line guards. |
| `booking_sync/` | Read-only PMS (OwlNest) order collector (`owlnest_client.py`), verified XLSX builder (`build_xlsx.py`), and gated uploader (`sync_orders.py`). Enforces GET-only HTTP sessions and blocks upload on unmapped fields. |
| `patrol/` | Local-first LINE OA shadow ledger (`line_local_store.py`), bounded CDP helper (`line_cdp.py`), login tab guard (`line_tab_guard.py`), and Worker shadow importer (`shadow_import.mjs`). Prevents double replies when staff answer directly on mobile. |
| `notify/` | Cross-platform operational alert dispatcher (`notify.py`, `notify.ps1`) supporting Telegram, ntfy, and generic webhooks via environment variables. |
| `knowledge/` | Canonical B&B knowledge-base template for **Example B&B** (`00_core_rules.md` through `05_faq_template.md`, `knowledge.example.json`) plus SHA-256 sync verification (`check_fingerprints.py`). |
| `ops/` | Online read-only SQLite hot backup (`sqlite_online_backup.py`) and pre-publish privacy/secret scanner (`secret_scan.py`). |

---

## Installation

### Prerequisites
- **Node.js 20+** (for `worker/` and `patrol/shadow_import.mjs`)
- **Python 3.11+** (for `bridges/`, `booking_sync/`, `patrol/`, `notify/`, `ops/`)
- Optional: **Cloudflare account + Wrangler CLI** (for deploying `worker/` to Cloudflare Workers & D1)

### 1. Install Worker dependencies
```bash
cd worker
npm install
```

### 2. Install Python dependencies
```bash
python -m venv .venv
# Linux / macOS:
source .venv/bin/activate
# Windows PowerShell:
# .\.venv\Scripts\Activate.ps1

pip install requests openpyxl pytest pyyaml
# Optional (only needed if using browser CDP or Playwright PMS auth):
# pip install websocket-client playwright
```

---

## Configuration

1. Copy the template files and fill in your own values (never commit real secrets or guest data):
   ```bash
   cp .env.example .env
   cp config.example.yaml config.yaml
   cp worker/wrangler.example.jsonc worker/wrangler.jsonc
   cp bridges/agent_bridge/config.example.json bridges/agent_bridge/config.json
   cp bridges/ai_poller/config.example.json bridges/ai_poller/config.json
   ```
2. Edit `worker/wrangler.jsonc` with your own Cloudflare D1 `database_name` and `database_id`.
3. Customize your property inventory, addresses, bank account hint, and phone in:
   - `worker/src/inventory.ts` (buildings & room counts)
   - `worker/src/notifications.ts` (check-in / payment reminder templates)
   - `worker/src/cleaningTemplates.ts` (housekeeping fee templates)
   - `knowledge/*.md` (your property's real rate card, operating policies, and FAQ)
4. Upload secrets to Cloudflare Workers (never put secrets in `wrangler.jsonc`):
   ```bash
   cd worker
   npx wrangler secret put LINE_CHANNEL_SECRET
   npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
   npx wrangler secret put ADMIN_API_TOKEN
   npx wrangler secret put THERE_BRIDGE_TOKEN
   npx wrangler secret put ODIN_IMPORT_TOKEN
   ```

---

## Running

### Cloudflare Worker (local dev or cloud deploy)
```bash
cd worker
# Apply D1 migrations locally
npx wrangler d1 migrations apply bnb-ops-db --local
# Start local development server
npm run dev
# Deploy to Cloudflare
npm run deploy
```

### AI Drafting Bridge
```bash
# Compile knowledge base and run one poll cycle
export BNB_BRIDGE_TOKEN="your-bridge-token"
python bridges/agent_bridge/poller.py --build-knowledge
python bridges/agent_bridge/poller.py --once
```

### PMS Booking Sync (dry-run by default; requires `--upload` to push)
```bash
export PMS_HOTEL_ID="1000"
export PMS_IMPORT_TOKEN="your-import-token"
python booking_sync/sync_orders.py
```

### Operational Alerts
```bash
python notify/notify.py --level urgent --message "Worker health check failed" --dry-run
```

### Online SQLite Backup & Privacy Scan
```bash
python ops/sqlite_online_backup.py --source ./data/line/line_local.sqlite3 --dest ./backup/line_backup.sqlite3
python ops/secret_scan.py .
```

---

## Testing

All suites run offline with synthetic fixtures and never touch live LINE or PMS endpoints:

```bash
# 1. Worker TypeScript typecheck & Vitest suite
cd worker
npm run typecheck
npm test

# 2. Shadow-ledger importer tests (Node built-in test runner)
cd ../patrol
node --test test_shadow_import.mjs

# 3. Python test suites
cd ..
pytest bridges/agent_bridge/test_poller.py \
       bridges/ai_poller/test_reply_guards.py \
       bridges/ai_poller/test_model_process.py \
       booking_sync/test_sync.py \
       patrol/test_line_cdp.py \
       patrol/test_line_local_store.py \
       patrol/test_line_tab_guard.py \
       notify/test_notify.py \
       ops/test_sqlite_online_backup.py
```

---

## Limitations & Safety Boundaries

- **Single-property focus:** Designed for one small B&B / guesthouse (1–10 villas/rooms). Multi-tenant SaaS isolation is intentionally out of scope.
- **Human-in-the-loop by default:** Auto-reply is paused (`fail-closed`) unless explicitly enabled and allowlisted. High-risk topics (availability claims, discounts, payment confirmation, door lock codes, cancellations/refunds) are enforced as hard red lines.
- **PMS integration relies on authenticated read-only endpoints:** OwlNest does not provide a public webhook API; `booking_sync/` uses a read-only GET client with strict schema validation and quarantines any export with unmapped codes.
- **LINE OA shadow scan uses an existing CDP browser session:** Because LINE Official Account Manager and LINE Messaging API use different internal user IDs, preventing double-replies when staff reply manually requires matching messages in the shadow ledger.
- **No real secrets or guest data included:** All IDs, room configs, addresses, bank accounts, phone numbers, and knowledge files in this repository are synthetic examples (`Example B&B` / `192.0.2.x`).

---

## 繁體中文說明

### 這是什麼？
**Minsu Ops Hub（民宿營運中台通用開源版）** 是一套專為小型民宿、包棟莊園設計的自架營運中台。它把 **LINE 官方帳號客服**、**AI 擬稿＋業主後台批核**、**訂房平台（如 OwlNest）訂單同步**、**房務清潔派工**、**LINE 後台防重複回覆影子帳本** 與 **維運推播告警** 整合在同一套資料庫上。

### 核心設計原則
1. **發送權單一守門（Fail-Closed）**：所有對外發送都由 `worker/` 統一控管，內建停機總閘、白名單、新鮮度檢查與五道紅線護欄（不亂報空房、不自創折扣、不自行確認匯款、不提前發門鎖密碼、取消退款轉人工）。本地橋接器只產草稿，不直接碰 LINE 發送 API。
2. **防止重複回覆**：民宿業主常在手機 LINE OA 直接回覆客人。`patrol/` 會把 LINE 後台訊息同步到本地影子帳本，發送前自動比對該題是否已被人工或平台自動回應，避免重複打擾客人。
3. **知識庫裁決優先序**：`knowledge/` 提供可直接套用的範例民宿知識庫結構（房價表 > 現行營運規則 > 匯款確認規則 > 標準問答庫 > 口吻與紅線），搭配 `check_fingerprints.py` 確認線上與本地一致。
4. **跨平台零硬編碼憑證**：所有金鑰與設定改由環境變數（`.env`）或 Cloudflare Worker Secrets 讀取，不依賴特定作業系統的加密機制，也不含任何真實民宿資料。

### 快速開始（中文摘要）
1. 複製 `.env.example`、`config.example.yaml`、`worker/wrangler.example.jsonc` 與各橋接器的 `config.example.json`，填入您自己的民宿資料與 API 金鑰。
2. 將 `knowledge/` 裡的範例民宿內容（房型、房價、規則、問答）改寫為您民宿的實際規定，並依需求調整 `worker/src/inventory.ts`、`worker/src/notifications.ts` 與 `worker/src/cleaningTemplates.ts`。
3. 進入 `worker/` 執行 `npm install && npm run typecheck && npm test` 確認環境正常，再透過 `npx wrangler d1 migrations apply` 與 `npm run deploy` 部署上線。
4. 啟動 `bridges/` 擬稿橋接與 `booking_sync/` 訂單同步，並於開通自動回覆前先以測試帳號完成完整驗收。

---

## License

Released under the [MIT License](./LICENSE).
