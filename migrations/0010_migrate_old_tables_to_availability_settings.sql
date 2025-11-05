-- Migration: Migrate data from old separate tables to consolidated availability_settings
-- This migrates existing booking_rules, business_hours, and cancellation_rules data
-- Run this AFTER verifying all code references have been updated

-- Step 1: Migrate booking_rules to availability_settings
INSERT INTO `availability_settings` (
  `id`,
  `organization_id`,
  `config`,
  `created_at`,
  `updated_at`
)
SELECT 
  UUID() as `id`,
  `organization_id`,
  JSON_OBJECT(
    'business_hours', JSON_ARRAY(),
    'booking_rules', JSON_OBJECT(
      'earliestBookingHours', 
      CASE 
        WHEN `earliest_booking_unit` = 'days' THEN `earliest_booking_value` * 24
        ELSE `earliest_booking_value`
      END,
      'latestBookingDays',
      CASE 
        WHEN `latest_booking_unit` = 'weeks' THEN `latest_booking_value` * 7
        WHEN `latest_booking_unit` = 'months' THEN `latest_booking_value` * 30
        ELSE `latest_booking_value`
      END
    ),
    'cancellation_rules', JSON_OBJECT(
      'refundType', 'partial',
      'cancelBeforeHours', 24,
      'refundPercent', 50
    ),
    'rescheduling_policy', JSON_OBJECT(
      'type', 'always'
    )
  ) as `config`,
  `created_at`,
  `updated_at`
FROM `booking_rules` br
WHERE NOT EXISTS (
  SELECT 1 FROM `availability_settings` avs
  WHERE avs.`organization_id` = br.`organization_id`
)
ON DUPLICATE KEY UPDATE
  `config` = JSON_SET(
    `availability_settings`.`config`,
    '$.booking_rules',
    JSON_OBJECT(
      'earliestBookingHours',
      CASE 
        WHEN (SELECT `earliest_booking_unit` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1) = 'days'
        THEN (SELECT `earliest_booking_value` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1) * 24
        ELSE (SELECT `earliest_booking_value` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1)
      END,
      'latestBookingDays',
      CASE 
        WHEN (SELECT `latest_booking_unit` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1) = 'weeks'
        THEN (SELECT `latest_booking_value` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1) * 7
        WHEN (SELECT `latest_booking_unit` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1) = 'months'
        THEN (SELECT `latest_booking_value` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1) * 30
        ELSE (SELECT `latest_booking_value` FROM `booking_rules` WHERE `organization_id` = `availability_settings`.`organization_id` LIMIT 1)
      END
    )
  ),
  `updated_at` = CURRENT_TIMESTAMP;

-- Step 2: Merge business_hours into existing availability_settings
UPDATE `availability_settings` avs
INNER JOIN (
  SELECT 
    `organization_id`,
    JSON_ARRAYAGG(
      JSON_OBJECT(
        'dayOfWeek', `day_of_week`,
        'isOpen', `is_open`,
        'startTime', TIME_FORMAT(`start_time`, '%H:%i'),
        'endTime', TIME_FORMAT(`end_time`, '%H:%i')
      )
    ) as business_hours_array
  FROM `business_hours`
  GROUP BY `organization_id`
) bh ON avs.`organization_id` = bh.`organization_id`
SET 
  `config` = JSON_SET(`config`, '$.business_hours', bh.business_hours_array),
  `updated_at` = CURRENT_TIMESTAMP;

-- Step 3: Merge cancellation_rules into existing availability_settings
UPDATE `availability_settings` avs
INNER JOIN `cancellation_rules` cr ON avs.`organization_id` = cr.`organization_id`
SET 
  `config` = JSON_SET(
    `config`,
    '$.cancellation_rules',
    JSON_OBJECT(
      'refundType', 
      CASE cr.`policy`
        WHEN 'free' THEN 'free'
        WHEN 'partial' THEN 'partial'
        WHEN 'none' THEN 'none'
        ELSE 'partial'
      END,
      'cancelBeforeHours', cr.`time_limit`,
      'refundPercent', cr.`refund_percentage`
    )
  ),
  `config` = JSON_SET(
    `config`,
    '$.rescheduling_policy',
    JSON_OBJECT(
      'type',
      CASE cr.`rescheduling_policy`
        WHEN 'allowed' THEN 'always'
        WHEN 'timeLimit' THEN 'allowed_until'
        WHEN 'notAllowed' THEN 'not_allowed'
        ELSE 'always'
      END,
      'rescheduleBeforeHours', cr.`rescheduling_time_limit`
    )
  ),
  `updated_at` = CURRENT_TIMESTAMP;

-- Note: After verifying the migration worked correctly, you can drop the old tables:
-- DROP TABLE IF EXISTS `booking_rules`;
-- DROP TABLE IF EXISTS `business_hours`;
-- DROP TABLE IF EXISTS `cancellation_rules`;
-- DROP TABLE IF EXISTS `todo`; (if confirmed unused)
-- DROP TABLE IF EXISTS `organization`; (if confirmed unused)

