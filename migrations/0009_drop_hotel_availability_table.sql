-- Migration: Drop deprecated hotel_availability table
-- This table has been consolidated into availability_settings
-- Run this AFTER verifying that migration 0008 successfully migrated all data

-- Drop foreign key constraint first
-- Note: If the constraint doesn't exist, this will error, but that's okay - just proceed
ALTER TABLE `hotel_availability` DROP FOREIGN KEY `hotel_availability_org_fk`;

-- Drop unique index
-- Note: If the index doesn't exist, this will error, but that's okay - just proceed
ALTER TABLE `hotel_availability` DROP INDEX `hotel_availability_org_unique`;

-- Drop the table (this will work even if the above statements failed)
DROP TABLE IF EXISTS `hotel_availability`;

