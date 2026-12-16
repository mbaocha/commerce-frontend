-- Extend cancellations table for refund tracking
BEGIN;

ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS refund_amount NUMERIC(10,2) DEFAULT 0.00 NOT NULL;

ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS refund_status VARCHAR(20) DEFAULT 'not_applicable' NOT NULL;

ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMP NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cancellations_refund_status_check'
      AND conrelid = 'cancellations'::regclass
  ) THEN
    ALTER TABLE cancellations
      ADD CONSTRAINT cancellations_refund_status_check
      CHECK (refund_status IN ('not_applicable','pending','processed','failed'));
  END IF;
END;
$$;

COMMIT;

