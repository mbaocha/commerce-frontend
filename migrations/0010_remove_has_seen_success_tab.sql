-- Remove has_seen_success_tab column from organizations table
-- This feature has been replaced with auto-redirect functionality

ALTER TABLE `organizations` 
DROP COLUMN `has_seen_success_tab`;

