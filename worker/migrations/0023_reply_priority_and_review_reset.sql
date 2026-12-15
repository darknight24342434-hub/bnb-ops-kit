-- 2026-08-06: retire allowlist admission gating.
-- Every 1:1 guest may enter BangBang drafting.  The former list is retained
-- only as a queue-priority hint.
INSERT INTO app_settings (key, value, updated_at)
SELECT 'there_reply_priority', value, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM app_settings
WHERE key = 'there_reply_allowlist'
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;

DELETE FROM app_settings WHERE key = 'there_reply_allowlist';

-- Preserve the pre-reset review ledger without leaving stale rows actionable
-- or visible in the live review counters.
CREATE TABLE IF NOT EXISTS reply_review_items_archive (
  reset_id TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_message_id TEXT,
  source_text TEXT,
  draft_text TEXT NOT NULL,
  draft_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  decision TEXT,
  decided_by TEXT,
  decided_at TEXT,
  sent_at TEXT,
  line_status INTEGER,
  blocked_reason TEXT,
  final_text TEXT,
  annotation TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (reset_id, id)
);

INSERT INTO reply_review_items_archive (
  reset_id, archived_at, id, conversation_id, source_message_id, source_text,
  draft_text, draft_kind, status, decision, decided_by, decided_at, sent_at,
  line_status, blocked_reason, final_text, annotation, created_at, updated_at
)
SELECT
  'review-reset-20260806', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), id, conversation_id,
  source_message_id, source_text, draft_text, draft_kind, status, decision,
  decided_by, decided_at, sent_at, line_status, blocked_reason, final_text,
  annotation, created_at, updated_at
FROM reply_review_items
WHERE created_at <= '2026-08-06T08:39:05.928Z';

-- The reset has a fixed watermark so a genuinely new draft created during the
-- deploy/migration window is never erased with the stale dashboard history.
DELETE FROM reply_review_items
WHERE created_at <= '2026-08-06T08:39:05.928Z';
