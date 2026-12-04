CREATE TABLE `personal_agent_oauth_claims` (
	`organization_id` text NOT NULL,
	`digest` text NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT `personal_agent_oauth_claims_pk` PRIMARY KEY(`organization_id`, `digest`),
	CONSTRAINT `fk_personal_agent_oauth_claims_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `personal_agent_oauth_claims_expiry` ON `personal_agent_oauth_claims` (`organization_id`,`expires_at`);