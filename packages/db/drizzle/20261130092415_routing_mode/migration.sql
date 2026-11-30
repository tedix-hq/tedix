CREATE TABLE `routing_decisions` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`work_item_id` text,
	`work_title` text,
	`mode` text NOT NULL,
	`mode_source` text NOT NULL,
	`status` text NOT NULL,
	`executor` text,
	`likelihood` real,
	`offered` text NOT NULL,
	`model` text NOT NULL,
	`latency_ms` integer NOT NULL,
	`reason` text,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_routing_decisions_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `routing_mode_settings` (
	`organization_id` text NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`mode` text NOT NULL,
	`economy_success_floor` real,
	`label` text,
	`updated_by` text,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_routing_mode_settings_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `routing_decisions_org_created_idx` ON `routing_decisions` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `routing_mode_settings_scope_unique` ON `routing_mode_settings` (`organization_id`,`scope`,`scope_id`);