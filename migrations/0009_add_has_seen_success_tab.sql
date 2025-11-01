-- Add has_seen_success_tab column to organizations table
ALTER TABLE `organizations` 
ADD COLUMN `has_seen_success_tab` BOOLEAN DEFAULT FALSE 
AFTER `onboarding_completed_at`;

