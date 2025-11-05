-- Migration: Rename business_id to organization_id and change type from VARCHAR to INT
-- This migration:
-- 1. Adds new organization_id column (INT)
-- 2. Migrates data from business_id (converting string IDs to integers)
-- 3. Drops old business_id column and indexes
-- 4. Adds foreign key constraint
-- 5. Creates new indexes

-- Step 1: Add new organization_id column
ALTER TABLE `availability_settings` 
  ADD COLUMN `organization_id` INT NOT NULL AFTER `id`;

-- Step 2: Migrate data from business_id to organization_id
-- Convert string business_id values to integers (assuming they are numeric strings)
UPDATE `availability_settings` 
SET `organization_id` = CAST(`business_id` AS UNSIGNED)
WHERE `business_id` REGEXP '^[0-9]+$';

-- Step 3: Drop old indexes and unique constraint
DROP INDEX `availability_settings_business_id_idx` ON `availability_settings`;
DROP INDEX `availability_settings_business_id_unique` ON `availability_settings`;

-- Step 4: Drop old business_id column
ALTER TABLE `availability_settings` 
  DROP COLUMN `business_id`;

-- Step 5: Add foreign key constraint
ALTER TABLE `availability_settings` 
  ADD CONSTRAINT `availability_settings_organization_id_organizations_id_fk` 
  FOREIGN KEY (`organization_id`) 
  REFERENCES `organizations`(`id`) 
  ON DELETE CASCADE 
  ON UPDATE NO ACTION;

-- Step 6: Create new unique index and regular index
CREATE UNIQUE INDEX `availability_settings_organization_id_unique` 
  ON `availability_settings` (`organization_id`);
CREATE INDEX `availability_settings_organization_id_idx` 
  ON `availability_settings` (`organization_id`);

