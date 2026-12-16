-- Migration: Create payment_options_settings table
-- This migration creates a table to store front-desk operational payment configurations
-- Each organization can configure which payment methods are enabled and customize their display labels

-- Step 1: Create payment_options_settings table
CREATE TABLE IF NOT EXISTS payment_options_settings (
  id UUID PRIMARY KEY,
  organization_id INT NOT NULL,
  config JSONB NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);

-- Step 2: Create unique index to ensure one settings record per organization
CREATE UNIQUE INDEX IF NOT EXISTS payment_options_settings_organization_id_unique
  ON payment_options_settings(organization_id);

-- Step 3: Create index for efficient querying by organization
CREATE INDEX IF NOT EXISTS payment_options_settings_organization_id_idx
  ON payment_options_settings(organization_id);

-- Note: The config JSONB column stores payment method configurations in the following format:
-- {
--   "paymentMethods": [
--     {
--       "id": "cash",
--       "enabled": true,
--       "displayLabel": "Cash",
--       "fullName": "Cash",
--       "notes": "Optional notes"
--     },
--     ...
--   ]
-- }

