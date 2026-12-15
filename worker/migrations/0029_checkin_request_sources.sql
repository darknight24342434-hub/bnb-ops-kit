CREATE TABLE IF NOT EXISTS checkin_request_sources (
  source_message_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  source_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (request_id) REFERENCES checkin_requests(id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO checkin_request_sources (
  source_message_id, request_id, source_text, created_at
)
SELECT source_message_id, id, source_text, created_at
  FROM checkin_requests;

CREATE INDEX IF NOT EXISTS idx_checkin_request_sources_request
  ON checkin_request_sources(request_id, created_at);
