-- Ensure updated_at bumps on every change to catalog_items (insert/update/soft-delete)
CREATE OR REPLACE FUNCTION set_catalog_items_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply trigger for insert and update
DROP TRIGGER IF EXISTS trg_catalog_items_updated_at ON catalog_items;
CREATE TRIGGER trg_catalog_items_updated_at
BEFORE INSERT OR UPDATE ON catalog_items
FOR EACH ROW
EXECUTE FUNCTION set_catalog_items_updated_at();

-- Unique active service name per org (case-insensitive), allowing inactive duplicates
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_service_name
ON catalog_items (organization_id, lower(name))
WHERE type = 'service' AND is_active = true;

-- Index for fast tenant catalog versioning
CREATE INDEX IF NOT EXISTS idx_catalog_org_updated
ON catalog_items (organization_id, updated_at DESC);

