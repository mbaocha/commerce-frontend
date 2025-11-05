-- SQL Commands to Drop Deprecated Tables
-- Run these commands manually in MySQL after verifying:
-- 1. All code references have been updated (✅ Done)
-- 2. Migration 0010 has been run and data verified
-- 3. Application is working correctly with new consolidated table

-- ============================================================================
-- Step 1: Drop Foreign Key Constraints
-- ============================================================================
-- Note: MySQL doesn't support IF EXISTS for DROP FOREIGN KEY
-- If a constraint doesn't exist, the command will fail - that's okay, just continue

ALTER TABLE `booking_rules` DROP FOREIGN KEY `booking_rules_organization_id_organizations_id_fk`;
ALTER TABLE `business_hours` DROP FOREIGN KEY `business_hours_organization_id_organizations_id_fk`;
ALTER TABLE `cancellation_rules` DROP FOREIGN KEY `cancellation_rules_organization_id_organizations_id_fk`;

-- ============================================================================
-- Step 2: Drop Indexes
-- ============================================================================
-- Note: MySQL doesn't support IF EXISTS for DROP INDEX
-- If an index doesn't exist, the command will fail - that's okay, just continue

ALTER TABLE `booking_rules` DROP INDEX `organization_booking_rules_unique`;
ALTER TABLE `business_hours` DROP INDEX `organization_day_unique`;
ALTER TABLE `cancellation_rules` DROP INDEX `organization_cancellation_rules_unique`;

-- ============================================================================
-- Step 3: Drop Deprecated Tables
-- ============================================================================

DROP TABLE IF EXISTS `booking_rules`;
DROP TABLE IF EXISTS `business_hours`;
DROP TABLE IF EXISTS `cancellation_rules`;

-- ============================================================================
-- Step 4: Drop Unused Tables (OPTIONAL - Verify First)
-- ============================================================================
-- Uncomment these only after verifying they are truly unused:

-- DROP TABLE IF EXISTS `todo`;  -- Test/dev table, verify unused first
-- DROP TABLE IF EXISTS `organization`;  -- Verify this is unused vs `organizations`

