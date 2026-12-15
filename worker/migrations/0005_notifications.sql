ALTER TABLE bookings ADD COLUMN door_code TEXT;

CREATE TABLE notification_log (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  payload_preview TEXT
);

CREATE UNIQUE INDEX idx_notification_once ON notification_log(order_no, kind, target);
CREATE INDEX idx_notification_log_sent_at ON notification_log(sent_at);
