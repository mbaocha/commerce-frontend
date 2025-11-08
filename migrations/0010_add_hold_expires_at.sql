-- Add hold_expires_at columns to booking tables to track hold expiry times
ALTER TABLE room_reservations
  ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;

UPDATE room_reservations
SET hold_expires_at = COALESCE(hold_expires_at, COALESCE(created_at, NOW()) + INTERVAL '15 minutes');

ALTER TABLE room_reservations
  ALTER COLUMN hold_expires_at SET NOT NULL;

ALTER TABLE service_bookings
  ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;

UPDATE service_bookings
SET hold_expires_at = COALESCE(hold_expires_at, COALESCE(created_at, NOW()) + INTERVAL '15 minutes');

ALTER TABLE service_bookings
  ALTER COLUMN hold_expires_at SET NOT NULL;

