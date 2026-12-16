-- Rename payment_settings table to billing_subscriptions and update related database objects
BEGIN;

ALTER TABLE IF EXISTS payment_settings RENAME TO billing_subscriptions;

-- Update sequence name if it still uses the old naming convention
ALTER SEQUENCE IF EXISTS payment_settings_id_seq RENAME TO billing_subscriptions_id_seq;

-- Align constraint and index names with the new table name
ALTER INDEX IF EXISTS payment_settings_organization_id_key RENAME TO billing_subscriptions_organization_id_key;
ALTER INDEX IF EXISTS organization_payment_unique RENAME TO organization_billing_subscription_unique;

-- Rename updated-at trigger
ALTER TRIGGER update_payment_settings_updated_at ON billing_subscriptions RENAME TO update_billing_subscriptions_updated_at;

COMMIT;

