-- 0022: console shadow ledger
-- Read model only. PM applies this migration after review.

CREATE TABLE IF NOT EXISTS console_shadow_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  nickname TEXT,
  msg_time TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('guest', 'oa')),
  sender_class TEXT NOT NULL DEFAULT 'unclassified'
    CHECK (sender_class IN ('guest', 'ours', 'platform_auto', 'owner_manual', 'unclassified')),
  matched_our_ref TEXT,
  msg_type TEXT,
  text TEXT,
  scanned_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'console_scan'
);

CREATE INDEX IF NOT EXISTS idx_console_shadow_messages_chat_time
  ON console_shadow_messages(chat_id, msg_time);

CREATE TABLE IF NOT EXISTS console_shadow_scans (
  run_at TEXT PRIMARY KEY,
  ok INTEGER NOT NULL,
  chats_seen INTEGER NOT NULL DEFAULT 0,
  msgs_ingested INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
