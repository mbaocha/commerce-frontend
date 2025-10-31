-- Add onboarding_completed_at column to organizations table
ALTER TABLE `organizations` 
ADD COLUMN `onboarding_completed_at` timestamp NULL 
AFTER `current_onboarding_step`;

