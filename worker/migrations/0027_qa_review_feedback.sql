CREATE TABLE IF NOT EXISTS qa_review_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_at TEXT NOT NULL,
  ip TEXT,
  payload TEXT NOT NULL
);
