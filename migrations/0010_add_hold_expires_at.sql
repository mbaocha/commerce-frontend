-- Add hold_expires_at columns to booking tables to track hold expiry times
DO $$
BEGIN
  IF to_regclass('public.room_reservations') IS NOT NULL THEN
    ALTER TABLE room_reservations
      ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;

    UPDATE room_reservations
    SET hold_expires_at = COALESCE(hold_expires_at, COALESCE(created_at, NOW()) + INTERVAL '15 minutes');

    ALTER TABLE room_reservations
      ALTER COLUMN hold_expires_at SET NOT NULL;
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('public.service_bookings') IS NOT NULL THEN
    ALTER TABLE service_bookings
      ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;

    UPDATE service_bookings
    SET hold_expires_at = COALESCE(hold_expires_at, COALESCE(created_at, NOW()) + INTERVAL '15 minutes');

    ALTER TABLE service_bookings
      ALTER COLUMN hold_expires_at SET NOT NULL;
  END IF;
END
$$;

