-- Consolidated Migration for MySQL database
-- This file consolidates all migration SQL files into a single migration

-- ============================================================================
-- ORGANIZATIONS TABLE
-- Includes all columns from initial schema + all subsequent migrations
-- ============================================================================

CREATE TABLE IF NOT EXISTS `organizations` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` varchar(255) NOT NULL,
  `business_type` varchar(20),
  `business_name` varchar(255) NOT NULL,
  `first_name` varchar(100),
  `last_name` varchar(100),
  `business_category` varchar(100),
  `business_address` text,
  `business_phone` varchar(50),
  `business_about` text,
  `country` varchar(2),
  `current_onboarding_step` VARCHAR(50) NULL,
  `onboarding_completed_at` DATETIME(3) NULL,
  `stripe_customer_id` varchar(255) NULL,
  `stripe_subscription_id` varchar(255) NULL,
  `stripe_subscription_price_id` varchar(255) NULL,
  `stripe_subscription_status` varchar(255) NULL,
  `stripe_subscription_current_period_end` bigint NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `user_id` (`user_id`)
);

-- ============================================================================
-- FAQ TEMPLATES TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `faq_templates` (
  `id` int NOT NULL AUTO_INCREMENT,
  `question` text NOT NULL,
  `scope` varchar(20) NOT NULL,
  `category` varchar(100),
  `business_category` varchar(100),
  `display_order` int DEFAULT 0,
  `is_active` boolean DEFAULT true NOT NULL,
  `placeholder_hint` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `scope_idx` (`scope`),
  INDEX `business_category_idx` (`business_category`)
);

-- ============================================================================
-- FAQ ANSWERS TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `faq_answers` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `faq_template_id` int,
  `question` text NOT NULL,
  `answer` text NOT NULL,
  `category` varchar(100),
  `display_order` int DEFAULT 0,
  `is_visible` boolean DEFAULT true NOT NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP NOT NULL,
  PRIMARY KEY (`id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`faq_template_id`) REFERENCES `faq_templates`(`id`) ON DELETE SET NULL,
  UNIQUE KEY `organization_template_unique` (`organization_id`, `faq_template_id`),
  INDEX `organization_idx` (`organization_id`)
);

-- ============================================================================
-- SERVICES TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `services` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `name` varchar(255) NOT NULL,
  `role` varchar(100) NOT NULL,
  `price` decimal(10,2) NOT NULL,
  `duration_minutes` int NOT NULL,
  `details` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `organization_id` (`organization_id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

-- ============================================================================
-- BUSINESS HOURS TABLE (DEPRECATED)
-- This table has been consolidated into availability_settings
-- Migration script: 0010_migrate_old_tables_to_availability_settings.sql
-- This table will be dropped in migration 0011
-- ============================================================================
-- CREATE TABLE IF NOT EXISTS `business_hours` (
--   `id` int NOT NULL AUTO_INCREMENT,
--   `organization_id` int NOT NULL,
--   `day_of_week` int NOT NULL,
--   `is_open` boolean DEFAULT true NOT NULL,
--   `start_time` time,
--   `end_time` time,
--   `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
--   `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
--   PRIMARY KEY (`id`),
--   UNIQUE KEY `organization_day_unique` (`organization_id`, `day_of_week`),
--   FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
-- );

-- ============================================================================
-- BOOKING RULES TABLE (DEPRECATED)
-- This table has been consolidated into availability_settings
-- Migration script: 0010_migrate_old_tables_to_availability_settings.sql
-- This table will be dropped in migration 0011
-- ============================================================================
-- CREATE TABLE IF NOT EXISTS `booking_rules` (
--   `id` int NOT NULL AUTO_INCREMENT,
--   `organization_id` int NOT NULL,
--   `earliest_booking_value` int NOT NULL,
--   `earliest_booking_unit` varchar(20) NOT NULL,
--   `latest_booking_value` int NOT NULL,
--   `latest_booking_unit` varchar(20) NOT NULL,
--   `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
--   `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
--   PRIMARY KEY (`id`),
--   UNIQUE KEY `organization_booking_rules_unique` (`organization_id`),
--   FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
-- );

-- ============================================================================
-- HOLIDAYS TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `holidays` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `date` varchar(50) NOT NULL,
  `notes` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

-- ============================================================================
-- STAFF TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `staff` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `name` varchar(255) NOT NULL,
  `role` varchar(100) NOT NULL,
  `work_start_time` time,
  `work_end_time` time,
  `break_start_time` time,
  `break_end_time` time,
  `is_available` boolean DEFAULT true NOT NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

-- ============================================================================
-- STAFF LEAVE TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `staff_leave` (
  `id` int NOT NULL AUTO_INCREMENT,
  `staff_id` int NOT NULL,
  `start_date` varchar(50) NOT NULL,
  `end_date` varchar(50) NOT NULL,
  `notes` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  FOREIGN KEY (`staff_id`) REFERENCES `staff`(`id`) ON DELETE CASCADE
);

-- ============================================================================
-- WHATSAPP INTEGRATIONS TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `whatsapp_integrations` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `phone_number` varchar(50),
  `integration_type` varchar(50) NOT NULL,
  `is_active` boolean DEFAULT false NOT NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `organization_whatsapp_unique` (`organization_id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

-- ============================================================================
-- PAYMENT SETTINGS TABLE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `payment_settings` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `provider` varchar(50) NOT NULL,
  `bank_account` varchar(255),
  `sort_code` varchar(50),
  `plan` varchar(50),
  `is_active` boolean DEFAULT false NOT NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `organization_payment_unique` (`organization_id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

-- ============================================================================
-- CANCELLATION RULES TABLE (DEPRECATED)
-- This table has been consolidated into availability_settings
-- Migration script: 0010_migrate_old_tables_to_availability_settings.sql
-- This table will be dropped in migration 0011
-- ============================================================================
-- CREATE TABLE IF NOT EXISTS `cancellation_rules` (
--   `id` int NOT NULL AUTO_INCREMENT,
--   `organization_id` int NOT NULL,
--   `policy` varchar(20) NOT NULL,
--   `time_limit` int NOT NULL,
--   `refund_percentage` int NOT NULL,
--   `rescheduling_policy` varchar(20) NOT NULL,
--   `rescheduling_time_limit` int NOT NULL,
--   `created_at` timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
--   `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP NOT NULL,
--   PRIMARY KEY (`id`),
--   UNIQUE KEY `organization_cancellation_rules_unique` (`organization_id`),
--   FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
-- );

-- ============================================================================
-- SUBSCRIPTION CANCELLATIONS TABLE
-- Includes unique constraint from migration 0005
-- ============================================================================

CREATE TABLE IF NOT EXISTS `subscription_cancellations` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `stripe_subscription_id` varchar(255),
  `reason` varchar(50),
  `comment` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
  PRIMARY KEY (`id`),
  INDEX `org_idx` (`organization_id`),
  UNIQUE KEY `org_sub_unique` (`organization_id`, `stripe_subscription_id`)
);

CREATE TABLE IF NOT EXISTS `room_types` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `organization_id` INT NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `category` VARCHAR(50) NULL,
  `description` TEXT NULL,
  `price_per_night` DECIMAL(10,2) NOT NULL,
  `currency` VARCHAR(3) NOT NULL,
  `max_guests` INT NOT NULL,
  `inventory_count` INT NOT NULL,
  `min_stay_nights` INT DEFAULT 1,
  `max_stay_nights` INT NULL,
  `images_json` TEXT NULL,
  `is_active` BOOLEAN NOT NULL DEFAULT TRUE,
  `extra_bed_allowed` INT NOT NULL DEFAULT 0,
  `extra_bed_fee` DECIMAL(10,2) NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `room_types_organization_idx` (`organization_id`),
  CONSTRAINT `room_types_org_fk`
    FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================================
-- HOTEL AVAILABILITY TABLE (DEPRECATED)
-- This table has been consolidated into availability_settings
-- Migration script: 0008_migrate_hotel_availability_to_availability_settings.sql
-- ============================================================================
-- CREATE TABLE IF NOT EXISTS `hotel_availability` (
--   `id` INT NOT NULL AUTO_INCREMENT,
--   `organization_id` INT NOT NULL,
--   `rules_json` TEXT NOT NULL,
--   `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
--   `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
--   PRIMARY KEY (`id`),
--   UNIQUE KEY `hotel_availability_org_unique` (`organization_id`),
--   CONSTRAINT `hotel_availability_org_fk`
--     FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
-- ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================================
-- AVAILABILITY SETTINGS TABLE
-- Consolidated availability configuration for both general businesses and hotels
-- Replaces separate tables: business_hours, booking_rules, cancellation_rules, hotel_availability
-- 
-- Config JSON structure (all fields required except hotel_settings):
-- {
--   "business_hours": [
--     {
--       "dayOfWeek": number (0=Sunday, 1=Monday, ..., 6=Saturday),
--       "isOpen": boolean,
--       "startTime": string (HH:mm format),
--       "endTime": string (HH:mm format)
--     }
--   ],
--   "booking_rules": {
--     "earliestBookingHours": number,
--     "latestBookingDays": number
--   },
--   "cancellation_rules": {
--     "refundType": "free" | "partial" | "none",
--     "cancelBeforeHours": number,
--     "refundPercent": number (0-100)
--   },
--   "rescheduling_policy": {
--     "type": "always" | "allowed_until" | "not_allowed",
--     "rescheduleBeforeHours": number (optional, required for "allowed_until" and "not_allowed")
--   },
--   "hotel_settings": {  // Optional - only present for hotels
--     "checkInTime": string (HH:mm format),
--     "checkOutTime": string (HH:mm format),
--     "blackoutDates": [
--       {
--         "dateFrom": string (YYYY-MM-DD),
--         "dateTo": string | null (YYYY-MM-DD),
--         "notes": string | undefined
--       }
--     ]
--   }
-- }
-- ============================================================================

CREATE TABLE IF NOT EXISTS `availability_settings` (
  `id` varchar(36) NOT NULL,
  `organization_id` int NOT NULL,
  `config` json NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `availability_settings_organization_id_unique` (`organization_id`),
  INDEX `availability_settings_organization_id_idx` (`organization_id`),
  CONSTRAINT `availability_settings_organization_id_organizations_id_fk`
    FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;