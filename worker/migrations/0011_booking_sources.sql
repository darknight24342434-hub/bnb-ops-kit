ALTER TABLE bookings ADD COLUMN booking_source TEXT;

-- customer_source already exists as a nullable column from 0001_bookings.sql.
