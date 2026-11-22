-- Optimize organization lookup queries
-- These indexes ensure getOrganization() queries execute in constant time

-- Composite index for multi-tenant lookup: (clerk_org_id, organization_id, clerk_user_id)
-- This optimizes the JOIN query in getOrganization() when orgId is present
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_org_members_org_user_composite
ON organization_members(organization_id, clerk_user_id);

-- Index for organizations.clerk_org_id (if not already unique)
-- Note: UNIQUE constraint already creates an index, but this ensures it exists
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_organizations_clerk_org_id
ON organizations(clerk_org_id)
WHERE clerk_org_id IS NOT NULL;

-- Index for organizations.user_id (if not already unique)  
-- Note: UNIQUE constraint already creates an index, but this ensures it exists
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_organizations_user_id
ON organizations(user_id)
WHERE user_id IS NOT NULL;












