CREATE TABLE `personal_agent_refresh_grants` (
	`organization_id` text NOT NULL,
	`id` text NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	CONSTRAINT `personal_agent_refresh_grants_pk` PRIMARY KEY(`organization_id`, `id`),
	CONSTRAINT `fk_personal_agent_refresh_grants_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `personal_agent_refresh_grants_expiry` ON `personal_agent_refresh_grants` (`organization_id`,`expires_at`);