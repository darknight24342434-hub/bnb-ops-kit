CREATE TABLE line_groups (
  group_id TEXT PRIMARY KEY,
  joined_at TEXT,
  left_at TEXT,
  last_event_at TEXT
);

CREATE TABLE cleaning_reports (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  line_user_id TEXT,
  report_type TEXT NOT NULL,
  text TEXT,
  line_message_id TEXT,
  dispatch_id TEXT,
  reported_at TEXT NOT NULL
);

CREATE INDEX idx_cleaning_reports_date ON cleaning_reports(reported_at);
CREATE INDEX idx_cleaning_reports_group ON cleaning_reports(group_id);
