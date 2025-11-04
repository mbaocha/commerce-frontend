CREATE TABLE `room_types` (
	`id` int AUTO_INCREMENT NOT NULL,
	`organization_id` int NOT NULL,
	`name` varchar(255) NOT NULL,
	`category` varchar(50),
	`description` text,
	`price_per_night` decimal(10,2) NOT NULL,
	`currency` varchar(3) NOT NULL,
	`max_guests` int NOT NULL,
	`inventory_count` int NOT NULL,
	`min_stay_nights` int DEFAULT 1,
	`max_stay_nights` int,
	`images_json` text,
	`is_active` boolean NOT NULL DEFAULT true,
	`extra_bed_allowed` int NOT NULL DEFAULT 0,
	`extra_bed_fee` decimal(10,2),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `room_types_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `room_types` ADD CONSTRAINT `room_types_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `room_types_organization_idx` ON `room_types` (`organization_id`);