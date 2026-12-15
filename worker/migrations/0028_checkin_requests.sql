CREATE TABLE IF NOT EXISTS checkin_requests (
  id TEXT PRIMARY KEY,
  line_user_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_text TEXT NOT NULL,
  items_json TEXT NOT NULL,
  extracted_by TEXT NOT NULL DEFAULT 'keyword_v1',
  order_no TEXT,
  status TEXT NOT NULL DEFAULT 'needs_review',
  confirmed_by TEXT,
  confirmed_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_checkin_requests_source
  ON checkin_requests(source_message_id);
CREATE INDEX IF NOT EXISTS idx_checkin_requests_status
  ON checkin_requests(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_checkin_requests_order
  ON checkin_requests(order_no);
