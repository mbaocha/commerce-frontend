-- Migration: Drop deprecated tables after data migration
-- Run this AFTER verifying migration 0010 successfully migrated all data
-- and verifying that all code references have been updated

-- Drop foreign key constraints first
ALTER TABLE `booking_rules` DROP FOREIGN KEY IF EXISTS `booking_rules_organization_id_organizations_id_fk`;
ALTER TABLE `business_hours` DROP FOREIGN KEY IF EXISTS `business_hours_organization_id_organizations_id_fk`;
ALTER TABLE `cancellation_rules` DROP FOREIGN KEY IF EXISTS `cancellation_rules_organization_id_organizations_id_fk`;

-- Drop indexes
ALTER TABLE `booking_rules` DROP INDEX IF EXISTS `organization_booking_rules_unique`;
ALTER TABLE `business_hours` DROP INDEX IF EXISTS `organization_day_unique`;
ALTER TABLE `cancellation_rules` DROP INDEX IF EXISTS `organization_cancellation_rules_unique`;

-- Drop deprecated tables
DROP TABLE IF EXISTS `booking_rules`;
DROP TABLE IF EXISTS `business_hours`;
DROP TABLE IF EXISTS `cancellation_rules`;

-- Drop unused tables (verify these are truly unused before running)
-- DROP TABLE IF EXISTS `todo`;  -- Test/dev table, verify unused
-- DROP TABLE IF EXISTS `organization`;  -- Verify this is truly unused vs `organizations`

