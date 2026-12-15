CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  line_user_id TEXT NOT NULL,
  image_message_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  matched_order_no TEXT,
  note TEXT,
  received_at TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_payment_events_status ON payment_events(status);
CREATE INDEX IF NOT EXISTS idx_payment_events_line_user ON payment_events(line_user_id);
