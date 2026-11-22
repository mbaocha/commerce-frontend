-- Add canonical mapping for catalog items (services) while keeping existing data intact
ALTER TABLE catalog_items
ADD COLUMN IF NOT EXISTS canonical_key varchar(255);

-- Optional index to speed lookups by org + canonical key (nullable-safe)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_catalog_items_org_canonical
ON catalog_items (organization_id, canonical_key)
WHERE canonical_key IS NOT NULL;

