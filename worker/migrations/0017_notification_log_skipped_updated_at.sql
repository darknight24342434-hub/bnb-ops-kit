CREATE TABLE notification_log_0017 (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  payload_preview TEXT,
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'failed', 'retrying', 'skipped')),
  error TEXT
);

INSERT INTO notification_log_0017 (id, order_no, kind, target, sent_at, updated_at, payload_preview, status, error)
SELECT
  id,
  order_no,
  kind,
  target,
  sent_at,
  sent_at AS updated_at,
  payload_preview,
  CASE
    WHEN status = 'failed' AND target = 'not_configured' THEN 'skipped'
    WHEN status IN ('sent', 'failed', 'retrying') THEN status
    -- Unknown legacy statuses should fail closed instead of being treated as delivered.
    ELSE 'failed'
  END AS status,
  error
FROM notification_log;

DROP TABLE notification_log;
ALTER TABLE notification_log_0017 RENAME TO notification_log;

CREATE UNIQUE INDEX idx_notification_once ON notification_log(order_no, kind, target);
CREATE INDEX idx_notification_log_sent_at ON notification_log(sent_at);
CREATE INDEX idx_notification_log_status_sent_at ON notification_log(status, sent_at);
CREATE INDEX idx_notification_log_updated_at ON notification_log(updated_at);
