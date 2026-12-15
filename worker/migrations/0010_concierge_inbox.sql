-- 0010: there_inbox — There 收件佇列（斷線不漏訊息、自動重試、客人零重傳）
-- 客人訊息一到 Cloudflare 就先寫入本表（這條永遠在線）；AI小幫手（local-node Hermes）接線細節待建置；舊 admin-node 舊引擎/橋/通道已退役，
-- 由每分鐘 cron 掃 pending 自動補處理回覆。id = LINE message id（天然唯一＝冪等鍵，重送 webhook 不重複回覆）。
CREATE TABLE IF NOT EXISTS there_inbox (
  id TEXT PRIMARY KEY,                       -- LINE message id
  target TEXT NOT NULL,                      -- push 對象：1:1=userId，群組=groupId
  source_type TEXT NOT NULL,                 -- 'user' | 'group'
  message_type TEXT NOT NULL,                -- 'text' | 'image'
  payload TEXT,                              -- text=問題文字；image=NULL（重試時用 id 重新下載 content）
  status TEXT NOT NULL DEFAULT 'pending',    -- 'pending' | 'done' | 'failed'
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  received_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_there_inbox_pending ON there_inbox(status, received_at);

