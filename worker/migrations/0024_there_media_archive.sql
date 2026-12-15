-- 0024: persist LINE media before LINE's temporary content URL expires.
-- Large image bodies are base64-encoded into bounded chunks so no single D1
-- value or bridge response needs to carry the whole file.
CREATE TABLE IF NOT EXISTS there_media (
  message_id TEXT PRIMARY KEY,
  media_kind TEXT NOT NULL,
  mime_type TEXT,
  byte_length INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  last_error TEXT,
  stored_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (message_id) REFERENCES there_inbox(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS there_media_chunks (
  message_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  base64_data TEXT NOT NULL,
  PRIMARY KEY (message_id, chunk_index),
  FOREIGN KEY (message_id) REFERENCES there_media(message_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_there_media_status ON there_media(status, updated_at);
