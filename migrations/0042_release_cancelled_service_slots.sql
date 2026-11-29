-- Cancelled service bookings remain in history without occupying staff capacity.
ALTER TABLE bookings
  DROP CONSTRAINT bookings_staff_time_excl,
  ADD CONSTRAINT bookings_staff_time_excl
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'service' AND staff_id IS NOT NULL AND status <> 'cancelled');

-- To roll back, repeat the ALTER TABLE above with the original predicate:
-- WHERE (booking_type = 'service' AND staff_id IS NOT NULL).
-- PostgreSQL will reject that rollback if cancelled rows now overlap other rows.
