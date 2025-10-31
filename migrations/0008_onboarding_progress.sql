-- Add onboarding progress columns to organizations
ALTER TABLE `organizations`
  ADD COLUMN `current_onboarding_step` VARCHAR(50) NULL,
  ADD COLUMN `onboarding_completed_at` DATETIME(3) NULL;


