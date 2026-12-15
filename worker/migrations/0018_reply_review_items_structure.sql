-- 0018: reply review items structure fix
-- Rebuild check 1: reply_review_items has no unique index in 0015; preserve the two non-unique indexes below.
-- Fix only the proven-wrong FK: reply_review_items.conversation_id must not reference conversation_reply_states.
-- conversation_reply_state_events keeps its FK because a state-change event implies a concrete state row.
-- final_text is the exact full text the guest actually received. On rejection it must stay NULL:
-- NULL means nothing was sent; non-NULL means this is the original text seen by the guest.
-- decided_by is operator self-report, not verified identity; under a shared passcode any passcode holder can decide under another name.

CREATE TABLE reply_review_items_0018 (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  source_message_id TEXT,
  source_text TEXT,
  draft_text TEXT NOT NULL,
  draft_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'approved', 'edited', 'rejected', 'failed')),
  decision TEXT CHECK (decision IN ('send_as_is', 'send_edited', 'reject_to_human')),
  decided_by TEXT,
  decided_at TEXT,
  sent_at TEXT,
  line_status INTEGER,
  blocked_reason TEXT,
  final_text TEXT,
  annotation TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO reply_review_items_0018 (
  id,
  conversation_id,
  source_message_id,
  source_text,
  draft_text,
  draft_kind,
  status,
  decision,
  decided_by,
  decided_at,
  sent_at,
  line_status,
  blocked_reason,
  final_text,
  annotation,
  created_at,
  updated_at
)
SELECT
  id,
  conversation_id,
  source_message_id,
  source_text,
  draft_text,
  draft_kind,
  status,
  decision,
  decided_by,
  decided_at,
  sent_at,
  line_status,
  blocked_reason,
  NULL AS final_text,
  NULL AS annotation,
  created_at,
  updated_at
FROM reply_review_items;

DROP TABLE reply_review_items;
ALTER TABLE reply_review_items_0018 RENAME TO reply_review_items;

-- Rebuild check 2: no IF NOT EXISTS here on purpose. In a rebuild the old indexes are
-- already gone with DROP TABLE, so a name collision means something unexpected survived --
-- we want that to fail loudly, not to be silently skipped and leave the table unindexed.
-- (IF NOT EXISTS is correct in re-runnable init migrations such as 0015; it is wrong here.
--  Same clause, opposite correctness depending on context.) Matches 0017's style.
CREATE INDEX idx_reply_review_items_status
  ON reply_review_items(status, created_at);

CREATE INDEX idx_reply_review_items_conversation
  ON reply_review_items(conversation_id, created_at);
