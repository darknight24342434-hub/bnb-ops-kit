ALTER TABLE notification_log ADD COLUMN status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'failed', 'retrying'));
ALTER TABLE notification_log ADD COLUMN error TEXT;

CREATE INDEX IF NOT EXISTS idx_notification_log_status_sent_at ON notification_log(status, sent_at);
