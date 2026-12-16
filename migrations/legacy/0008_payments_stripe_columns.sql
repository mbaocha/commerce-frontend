-- Extend payments table for Stripe reconciliation and add webhook events table
BEGIN;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS currency VARCHAR(10);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS amount_minor BIGINT DEFAULT 0 NOT NULL;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS stripe_payment_intent_id VARCHAR(255);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS stripe_charge_id VARCHAR(255);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'succeeded';

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS raw JSONB DEFAULT '{}'::jsonb NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payments_unique_stripe_intent'
      AND conrelid = 'payments'::regclass
  ) THEN
    ALTER TABLE payments
      ADD CONSTRAINT payments_unique_stripe_intent UNIQUE (organization_id, booking_type, booking_id, stripe_payment_intent_id);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS webhook_events (
  id SERIAL PRIMARY KEY,
  stripe_event_id VARCHAR(255) UNIQUE NOT NULL,
  type VARCHAR(100),
  received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  raw JSONB NOT NULL
);

COMMIT;


