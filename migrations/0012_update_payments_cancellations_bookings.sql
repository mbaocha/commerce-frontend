ALTER TABLE IF EXISTS payments
  DROP CONSTRAINT IF EXISTS payments_booking_type_check,
  DROP CONSTRAINT IF EXISTS payments_organization_id_booking_type_booking_id_stripe_payment_intent_id_key,
  DROP COLUMN IF EXISTS booking_type;

ALTER TABLE IF EXISTS cancellations
  DROP CONSTRAINT IF EXISTS cancellations_booking_type_check,
  DROP COLUMN IF EXISTS booking_type;

ALTER TABLE IF EXISTS payments
  ADD CONSTRAINT payments_organization_id_booking_id_stripe_payment_intent_id_key
    UNIQUE (organization_id, booking_id, stripe_payment_intent_id),
  ADD CONSTRAINT payments_booking_id_fkey
    FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE;

ALTER TABLE IF EXISTS cancellations
  ADD CONSTRAINT cancellations_booking_id_fkey
    FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE;

DROP INDEX IF EXISTS payments_booking_idx;
CREATE INDEX IF NOT EXISTS payments_booking_idx ON payments(booking_id);

DROP INDEX IF EXISTS cancellations_booking_idx;
CREATE INDEX IF NOT EXISTS cancellations_booking_idx ON cancellations(booking_id);

