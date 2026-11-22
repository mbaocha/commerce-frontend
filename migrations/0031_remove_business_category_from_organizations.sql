-- Remove legacy business_category column from organizations table
-- business_category_id is now the only source of truth

ALTER TABLE organizations
DROP COLUMN IF EXISTS business_category;

