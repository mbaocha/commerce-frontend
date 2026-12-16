-- Rename bookings.booked_for → bookings.booking_subject.
-- Canonical domain name: booking subject (person, vehicle, or other snapshot).
-- Safe/idempotent: only renames when booked_for exists and booking_subject does not.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'bookings'
      AND column_name = 'booked_for'
  ) AND NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'bookings'
      AND column_name = 'booking_subject'
  ) THEN
    ALTER TABLE bookings RENAME COLUMN booked_for TO booking_subject;
  END IF;
END $$;
