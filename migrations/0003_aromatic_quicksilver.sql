CREATE TABLE `organization_members` (
	`id` int AUTO_INCREMENT NOT NULL,
	`organization_id` int NOT NULL,
	`clerk_user_id` varchar(255) NOT NULL,
	`role` varchar(50) NOT NULL DEFAULT 'member',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `organization_members_id` PRIMARY KEY(`id`),
	CONSTRAINT `unique_member_org` UNIQUE(`organization_id`,`clerk_user_id`)
);
--> statement-breakpoint
ALTER TABLE `organizations` ADD CONSTRAINT `clerk_org_id_idx` UNIQUE(`clerk_org_id`);--> statement-breakpoint
ALTER TABLE `organizations` ADD `clerk_org_id` varchar(255);--> statement-breakpoint
ALTER TABLE `organization_members` ADD CONSTRAINT `organization_members_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `org_members_org_idx` ON `organization_members` (`organization_id`);--> statement-breakpoint
CREATE INDEX `org_members_user_idx` ON `organization_members` (`clerk_user_id`);