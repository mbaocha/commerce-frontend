-- Migration: Rename business_id to organization_id and change type from VARCHAR to INT
-- This properly renames the column and changes its type in the correct order

-- Step 1: Drop old indexes and unique constraint
ALTER TABLE `availability_settings` DROP INDEX `availability_settings_business_id_unique`;
DROP INDEX `availability_settings_business_id_idx` ON `availability_settings`;

-- Step 2: Rename column and change type from VARCHAR to INT
-- This also migrates data: string IDs will be converted to integers
-- Note: If business_id contains non-numeric values, this will fail
-- In that case, you'd need to clean the data first
ALTER TABLE `availability_settings` 
  CHANGE COLUMN `business_id` `organization_id` INT NOT NULL;

-- Step 3: Add foreign key constraint
ALTER TABLE `availability_settings` 
  ADD CONSTRAINT `availability_settings_organization_id_organizations_id_fk` 
  FOREIGN KEY (`organization_id`) 
  REFERENCES `organizations`(`id`) 
  ON DELETE CASCADE 
  ON UPDATE NO ACTION;

-- Step 4: Create new unique index and regular index
ALTER TABLE `availability_settings` 
  ADD CONSTRAINT `availability_settings_organization_id_unique` UNIQUE(`organization_id`);
CREATE INDEX `availability_settings_organization_id_idx` ON `availability_settings` (`organization_id`);
