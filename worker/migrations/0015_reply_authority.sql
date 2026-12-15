-- 0015: reply authority and review queue
-- conversation_id = LINE 1:1 userId / there_inbox.target. Missing state rows are treated as auto by code.

CREATE TABLE IF NOT EXISTS conversation_reply_states (
  conversation_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'auto' CHECK (status IN ('auto', 'human', 'hold')),
  claimed_by TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversation_reply_states_status
  ON conversation_reply_states(status, updated_at);

CREATE TABLE IF NOT EXISTS conversation_reply_state_events (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL CHECK (to_status IN ('auto', 'human', 'hold')),
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversation_reply_states(conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_reply_state_events_conversation
  ON conversation_reply_state_events(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS reply_review_items (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  source_message_id TEXT,
  source_text TEXT,
  draft_text TEXT NOT NULL,
  draft_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'approved', 'edited', 'rejected')),
  decision TEXT CHECK (decision IN ('send_as_is', 'send_edited', 'reject_to_human')),
  decided_by TEXT,
  decided_at TEXT,
  sent_at TEXT,
  line_status INTEGER,
  blocked_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversation_reply_states(conversation_id)
);

CREATE INDEX IF NOT EXISTS idx_reply_review_items_status
  ON reply_review_items(status, created_at);

CREATE INDEX IF NOT EXISTS idx_reply_review_items_conversation
  ON reply_review_items(conversation_id, created_at);
