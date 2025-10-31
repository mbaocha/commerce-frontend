-- Add current_onboarding_step column to organizations table
ALTER TABLE `organizations` 
ADD COLUMN `current_onboarding_step` varchar(50) NULL 
AFTER `business_about`;

