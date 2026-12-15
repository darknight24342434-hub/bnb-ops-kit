CREATE TABLE IF NOT EXISTS owner_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_at TEXT NOT NULL,
  source_ip TEXT,
  payload TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  notified_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_owner_submissions_status ON owner_submissions(status, submitted_at);
