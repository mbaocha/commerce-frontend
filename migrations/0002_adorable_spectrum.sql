CREATE TABLE `appointment_cancellations` (
	`id` int AUTO_INCREMENT NOT NULL,
	`appointment_id` int NOT NULL,
	`cancellation_type` varchar(20) NOT NULL,
	`reason` text,
	`cancelled_at` datetime NOT NULL,
	`notes` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `appointment_cancellations_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `appointment_payments` (
	`id` int AUTO_INCREMENT NOT NULL,
	`appointment_id` int NOT NULL,
	`amount` decimal(10,2) NOT NULL,
	`payment_method` varchar(50),
	`payment_date` datetime NOT NULL,
	`reference` varchar(255),
	`notes` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `appointment_payments_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `appointments` (
	`id` int AUTO_INCREMENT NOT NULL,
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
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `appointments_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `customers` (
	`id` int AUTO_INCREMENT NOT NULL,
	`organization_id` int NOT NULL,
	`name` varchar(255) NOT NULL,
	`email` varchar(255),
	`phone` varchar(50),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `customers_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `appointment_cancellations` ADD CONSTRAINT `appointment_cancellations_appointment_id_appointments_id_fk` FOREIGN KEY (`appointment_id`) REFERENCES `appointments`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `appointment_payments` ADD CONSTRAINT `appointment_payments_appointment_id_appointments_id_fk` FOREIGN KEY (`appointment_id`) REFERENCES `appointments`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `appointments` ADD CONSTRAINT `appointments_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `appointments` ADD CONSTRAINT `appointments_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `appointments` ADD CONSTRAINT `appointments_service_id_services_id_fk` FOREIGN KEY (`service_id`) REFERENCES `services`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `appointments` ADD CONSTRAINT `appointments_staff_id_staff_id_fk` FOREIGN KEY (`staff_id`) REFERENCES `staff`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `customers` ADD CONSTRAINT `customers_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `appointment_cancellations_appointment_idx` ON `appointment_cancellations` (`appointment_id`);--> statement-breakpoint
CREATE INDEX `appointment_cancellations_date_idx` ON `appointment_cancellations` (`cancelled_at`);--> statement-breakpoint
CREATE INDEX `appointment_payments_appointment_idx` ON `appointment_payments` (`appointment_id`);--> statement-breakpoint
CREATE INDEX `appointment_payments_date_idx` ON `appointment_payments` (`payment_date`);--> statement-breakpoint
CREATE INDEX `appointments_organization_idx` ON `appointments` (`organization_id`);--> statement-breakpoint
CREATE INDEX `appointments_customer_idx` ON `appointments` (`customer_id`);--> statement-breakpoint
CREATE INDEX `appointments_service_idx` ON `appointments` (`service_id`);--> statement-breakpoint
CREATE INDEX `appointments_staff_idx` ON `appointments` (`staff_id`);--> statement-breakpoint
CREATE INDEX `appointments_datetime_idx` ON `appointments` (`appointment_datetime`);--> statement-breakpoint
CREATE INDEX `appointments_status_idx` ON `appointments` (`status`);--> statement-breakpoint
CREATE INDEX `customers_organization_idx` ON `customers` (`organization_id`);