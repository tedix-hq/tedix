CREATE TABLE `machine_tool_grants` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`machine_name` text NOT NULL,
	`grantee_type` text NOT NULL,
	`grantee_id` text NOT NULL,
	`tool` text NOT NULL,
	`command` text,
	`folder` text,
	`granted_by` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`revoked_at` text,
	`revoked_by` text,
	CONSTRAINT `fk_machine_tool_grants_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "chk_machine_tool_grants_bounds" CHECK(("command" IS NULL OR length("command") <= 500)
				AND ("folder" IS NULL OR length("folder") <= 40))
);
--> statement-breakpoint
CREATE INDEX `idx_machine_tool_grants_grantee` ON `machine_tool_grants` (`org_id`,`grantee_type`,`grantee_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_machine_tool_grants_org_expires` ON `machine_tool_grants` (`org_id`,`expires_at`);