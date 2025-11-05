-- Migration: Migrate hotel_availability data to availability_settings
-- This consolidates hotel availability into the unified availability_settings table

-- Step 1: Migrate existing hotel_availability records to availability_settings
-- For each hotel_availability record, create or update availability_settings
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
      'earliestBookingHours', JSON_EXTRACT(`rules_json`, '$.booking_limits.earliest_booking_hours'),
      'latestBookingDays', JSON_EXTRACT(`rules_json`, '$.booking_limits.latest_booking_days')
    ),
    'cancellation_rules', JSON_OBJECT(
      'refundType', JSON_UNQUOTE(JSON_EXTRACT(`rules_json`, '$.cancellation_policy.refund_type')),
      'cancelBeforeHours', JSON_EXTRACT(`rules_json`, '$.cancellation_policy.cancel_before_hours'),
      'refundPercent', JSON_EXTRACT(`rules_json`, '$.cancellation_policy.refund_percent')
    ),
    'rescheduling_policy', JSON_OBJECT(
      'type', IF(
        JSON_UNQUOTE(JSON_EXTRACT(`rules_json`, '$.rescheduling_policy.type')) = 'always',
        'always',
        IF(
          JSON_UNQUOTE(JSON_EXTRACT(`rules_json`, '$.rescheduling_policy.type')) = 'allowed_until',
          'allowed_until',
          'always'
        )
      ),
      'rescheduleBeforeHours', JSON_EXTRACT(`rules_json`, '$.rescheduling_policy.reschedule_before_hours')
    ),
    'hotel_settings', JSON_OBJECT(
      'checkInTime', JSON_UNQUOTE(JSON_EXTRACT(`rules_json`, '$.check_in_time')),
      'checkOutTime', JSON_UNQUOTE(JSON_EXTRACT(`rules_json`, '$.check_out_time')),
      'blackoutDates', COALESCE(
        JSON_EXTRACT(`rules_json`, '$.blackout_dates'),
        JSON_ARRAY()
      )
    )
  ) as `config`,
  `created_at`,
  `updated_at`
FROM `hotel_availability` ha
WHERE NOT EXISTS (
  SELECT 1 FROM `availability_settings` avs
  WHERE avs.`organization_id` = ha.`organization_id`
)
ON DUPLICATE KEY UPDATE
  `config` = JSON_MERGE_PATCH(
    `availability_settings`.`config`,
    JSON_OBJECT(
      'hotel_settings', JSON_OBJECT(
        'checkInTime', JSON_UNQUOTE(JSON_EXTRACT(`hotel_availability`.`rules_json`, '$.check_in_time')),
        'checkOutTime', JSON_UNQUOTE(JSON_EXTRACT(`hotel_availability`.`rules_json`, '$.check_out_time')),
        'blackoutDates', COALESCE(
          JSON_EXTRACT(`hotel_availability`.`rules_json`, '$.blackout_dates'),
          JSON_ARRAY()
        )
      )
    )
  ),
  `updated_at` = CURRENT_TIMESTAMP;

-- Step 2: Drop the hotel_availability table (after migration is verified)
-- Uncomment this after verifying the migration worked correctly:
-- DROP TABLE IF EXISTS `hotel_availability`;

