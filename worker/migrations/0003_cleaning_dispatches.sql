CREATE TABLE cleaning_dispatches (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL,
  building TEXT NOT NULL,
  dispatch_date TEXT NOT NULL,
  has_bbq INTEGER NOT NULL DEFAULT 0,
  has_breakfast INTEGER NOT NULL DEFAULT 0,
  message_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE INDEX idx_cleaning_dispatches_status ON cleaning_dispatches(status);
CREATE INDEX idx_cleaning_dispatches_order ON cleaning_dispatches(order_no);
