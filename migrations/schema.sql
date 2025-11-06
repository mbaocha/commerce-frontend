CREATE TABLE IF NOT EXISTS `organizations` (
  `id` int NOT NULL AUTO_INCREMENT,
  `clerk_org_id` varchar(255) NULL,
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
  `stripe_connect_account_id` varchar(255) NULL,
  `stripe_connect_account_status` varchar(50) NULL,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `user_id` (`user_id`),
  UNIQUE KEY `clerk_org_id_idx` (`clerk_org_id`)
);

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

CREATE TABLE IF NOT EXISTS `organization_members` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `clerk_user_id` varchar(255) NOT NULL,
  `role` varchar(50) NOT NULL DEFAULT 'member',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `unique_member_org` (`organization_id`, `clerk_user_id`),
  INDEX `org_members_org_idx` (`organization_id`),
  INDEX `org_members_user_idx` (`clerk_user_id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS `customers` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `name` varchar(255) NOT NULL,
  `email` varchar(255),
  `phone` varchar(50),
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `customers_organization_idx` (`organization_id`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS `appointments` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `customer_id` int NOT NULL,
  `service_id` int NOT NULL,
  `staff_id` int NOT NULL,
  `appointment_date` date NOT NULL,
  `appointment_time` time NOT NULL,
  `appointment_datetime` datetime NOT NULL,
  `total_amount` decimal(10,2) NOT NULL,
  `paid_amount` decimal(10,2) NOT NULL DEFAULT '0.00',
  `balance_due` decimal(10,2) NOT NULL DEFAULT '0.00',
  `status` varchar(20) NOT NULL,
  `notes` text,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `appointments_organization_idx` (`organization_id`),
  INDEX `appointments_customer_idx` (`customer_id`),
  INDEX `appointments_service_idx` (`service_id`),
  INDEX `appointments_staff_idx` (`staff_id`),
  INDEX `appointments_datetime_idx` (`appointment_datetime`),
  INDEX `appointments_status_idx` (`status`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE RESTRICT,
  FOREIGN KEY (`service_id`) REFERENCES `services`(`id`) ON DELETE RESTRICT,
  FOREIGN KEY (`staff_id`) REFERENCES `staff`(`id`) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS `appointment_payments` (
  `id` int NOT NULL AUTO_INCREMENT,
  `appointment_id` int NOT NULL,
  `amount` decimal(10,2) NOT NULL,
  `payment_method` varchar(50),
  `payment_date` datetime NOT NULL,
  `reference` varchar(255),
  `notes` text,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `appointment_payments_appointment_idx` (`appointment_id`),
  INDEX `appointment_payments_date_idx` (`payment_date`),
  FOREIGN KEY (`appointment_id`) REFERENCES `appointments`(`id`) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS `appointment_cancellations` (
  `id` int NOT NULL AUTO_INCREMENT,
  `appointment_id` int NOT NULL,
  `cancellation_type` varchar(20) NOT NULL,
  `reason` text,
  `cancelled_at` datetime NOT NULL,
  `notes` text,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `appointment_cancellations_appointment_idx` (`appointment_id`),
  INDEX `appointment_cancellations_date_idx` (`cancelled_at`),
  FOREIGN KEY (`appointment_id`) REFERENCES `appointments`(`id`) ON DELETE CASCADE
);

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

CREATE TABLE IF NOT EXISTS `service_bookings` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `service_id` int NOT NULL,
  `staff_id` int,
  `customer_id` int NOT NULL,
  `start_time` datetime NOT NULL,
  `end_time` datetime NOT NULL,
  `status` enum('pending','confirmed','completed','cancelled') DEFAULT 'pending',
  `notes` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `prevent_staff_overlap` (`staff_id`, `start_time`, `end_time`),
  INDEX `service_bookings_organization_idx` (`organization_id`),
  INDEX `service_bookings_customer_idx` (`customer_id`),
  INDEX `service_bookings_service_idx` (`service_id`),
  INDEX `service_bookings_staff_idx` (`staff_id`),
  INDEX `service_bookings_start_time_idx` (`start_time`),
  INDEX `service_bookings_status_idx` (`status`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`service_id`) REFERENCES `services`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`staff_id`) REFERENCES `staff`(`id`) ON DELETE SET NULL,
  FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `room_reservations` (
  `id` int NOT NULL AUTO_INCREMENT,
  `organization_id` int NOT NULL,
  `room_type_id` int NOT NULL,
  `customer_id` int NOT NULL,
  `check_in` date NOT NULL,
  `check_out` date NOT NULL,
  `total_price` decimal(10,2),
  `status` enum('pending','confirmed','checked_in','checked_out','cancelled') DEFAULT 'pending',
  `notes` text,
  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `room_reservations_organization_idx` (`organization_id`),
  INDEX `room_reservations_room_type_idx` (`room_type_id`),
  INDEX `room_reservations_customer_idx` (`customer_id`),
  INDEX `room_reservations_check_in_idx` (`check_in`),
  INDEX `room_reservations_status_idx` (`status`),
  FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`room_type_id`) REFERENCES `room_types`(`id`) ON DELETE CASCADE,
  FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
