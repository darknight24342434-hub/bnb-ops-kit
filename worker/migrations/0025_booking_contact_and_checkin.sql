ALTER TABLE bookings ADD COLUMN customer_phone TEXT;
ALTER TABLE bookings ADD COLUMN checkin_status TEXT;
ALTER TABLE bookings ADD COLUMN checkin_status_synced_at TEXT;

CREATE INDEX IF NOT EXISTS idx_bookings_customer_phone ON bookings(customer_phone);
CREATE INDEX IF NOT EXISTS idx_bookings_checkin_sync ON bookings(checkin_date, checkin_status_synced_at);
