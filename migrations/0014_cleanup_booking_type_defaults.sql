ALTER TABLE payments
  ALTER COLUMN booking_type SET DEFAULT 'service';

ALTER TABLE cancellations
  ALTER COLUMN booking_type SET DEFAULT 'service';

UPDATE payments
SET booking_type = 'service'
WHERE booking_type = 'appointment';

UPDATE cancellations
SET booking_type = 'service'
WHERE booking_type = 'appointment';

ALTER TABLE payments
  DROP CONSTRAINT IF EXISTS payments_organization_id_booking_id_stripe_payment_intent_id_key;
ALTER TABLE payments
  DROP CONSTRAINT IF EXISTS payments_unique_stripe_intent;

DROP INDEX IF EXISTS payments_booking_idx;
DROP INDEX IF EXISTS payments_unique_stripe_intent;

CREATE INDEX payments_booking_idx
  ON payments(booking_type, booking_id);

CREATE UNIQUE INDEX payments_unique_stripe_intent
  ON payments(organization_id, booking_type, booking_id, stripe_payment_intent_id);

DROP INDEX IF EXISTS cancellations_booking_idx;

CREATE INDEX cancellations_booking_idx
  ON cancellations(booking_type, booking_id);

