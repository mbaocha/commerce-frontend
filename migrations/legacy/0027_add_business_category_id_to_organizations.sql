-- Add semantic business category identifier storage
ALTER TABLE organizations
ADD COLUMN IF NOT EXISTS business_category_id varchar(100);

-- Optional lookup index for filtering by category id
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_organizations_business_category_id
ON organizations(business_category_id)
WHERE business_category_id IS NOT NULL;

