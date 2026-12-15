CREATE TABLE draft_inquiries (
  id TEXT PRIMARY KEY,
  line_user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  matched_keyword TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
);

CREATE INDEX idx_draft_inquiries_status ON draft_inquiries(status, created_at);
CREATE INDEX idx_draft_inquiries_line_recent ON draft_inquiries(line_user_id, created_at);
