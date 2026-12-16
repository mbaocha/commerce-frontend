-- Remove legacy constraint that required staff_id for service bookings
ALTER TABLE bookings
DROP CONSTRAINT IF EXISTS bookings_check3;


