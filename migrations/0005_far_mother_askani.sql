CREATE TABLE `availability_settings` (
	`id` varchar(36) NOT NULL,
	`business_id` text NOT NULL,
	`config` json NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `availability_settings_id` PRIMARY KEY(`id`),
	CONSTRAINT `availability_settings_business_id_unique` UNIQUE(`business_id`)
);
--> statement-breakpoint
CREATE TABLE `hotel_availability` (
	`id` int AUTO_INCREMENT NOT NULL,
	`organization_id` int NOT NULL,
	`rules_json` text NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `hotel_availability_id` PRIMARY KEY(`id`),
	CONSTRAINT `hotel_availability_org_unique` UNIQUE(`organization_id`)
);
--> statement-breakpoint
ALTER TABLE `hotel_availability` ADD CONSTRAINT `hotel_availability_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `availability_settings_business_id_idx` ON `availability_settings` (`business_id`);