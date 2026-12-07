CREATE TABLE `personal_agent_device_grants` (
	`organization_id` text NOT NULL,
	`device_digest` text NOT NULL,
	`user_digest` text NOT NULL,
	`client_id` text NOT NULL,
	`consent` text NOT NULL,
	`expires_at` integer NOT NULL,
	`next_poll_at` integer NOT NULL,
	`poll_interval` integer NOT NULL,
	`decided_at` integer,
	`subject` text,
	CONSTRAINT `personal_agent_device_grants_pk` PRIMARY KEY(`organization_id`, `device_digest`),
	CONSTRAINT `fk_personal_agent_device_grants_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX `personal_agent_device_grants_user` ON `personal_agent_device_grants` (`organization_id`,`user_digest`);--> statement-breakpoint
CREATE INDEX `personal_agent_device_grants_expiry` ON `personal_agent_device_grants` (`organization_id`,`expires_at`);