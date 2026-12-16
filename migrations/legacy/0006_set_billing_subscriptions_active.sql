-- Ensure billing_subscriptions records default to active and backfill existing rows
BEGIN;

ALTER TABLE billing_subscriptions
  ALTER COLUMN is_active SET DEFAULT TRUE;

UPDATE billing_subscriptions
SET is_active = TRUE
WHERE is_active IS NOT TRUE;

COMMIT;

