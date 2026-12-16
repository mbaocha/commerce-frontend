-- Extend cancellations table for refund reconciliation
BEGIN;

ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS refund_amount_minor BIGINT DEFAULT 0 NOT NULL;

ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS refund_currency VARCHAR(10);

ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS processor_ref VARCHAR(255);

CREATE INDEX IF NOT EXISTS cancellations_refund_status_processed_idx
  ON cancellations(refund_status, processed_at);

COMMIT;

