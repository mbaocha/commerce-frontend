ALTER TABLE bookings
  DROP CONSTRAINT bookings_staff_time_excl,
  ADD CONSTRAINT bookings_staff_time_excl
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'service' AND staff_id IS NOT NULL
      AND status NOT IN ('cancelled', 'expired'));
