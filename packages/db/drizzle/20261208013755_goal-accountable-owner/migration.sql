-- tedix: destructive-reviewed Work-Item: 51de773e-453e-4b4c-9822-f8f77e6a46bc
-- tedix: cascade-reviewed Work-Item: 51de773e-453e-4b4c-9822-f8f77e6a46bc Table: tedi_objectives
-- D1 enforces foreign keys during a rebuild. Save the links and detach tasks
-- before the drop, so their rows and Work Items' internal_task_id survive.
CREATE TABLE `_goal_owner_links` AS
	SELECT 'project' AS kind, `id`, `objective_id` FROM `projects` WHERE `objective_id` IS NOT NULL
	UNION ALL SELECT 'work', `id`, `objective_id` FROM `work_items` WHERE `objective_id` IS NOT NULL
	UNION ALL SELECT 'task', `id`, `objective_id` FROM `tedi_tasks` WHERE `objective_id` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `_goal_owner_links_lookup` ON `_goal_owner_links` (`kind`, `id`);--> statement-breakpoint
-- Detach every reference with a plain UPDATE. Left to ON DELETE SET NULL, the
-- drop rewrites work_items inside a foreign key action, where SQLite ignores the
-- wake-outbox triggers' OR IGNORE and fails on an existing outbox row.
UPDATE `tedi_tasks` SET `objective_id` = NULL WHERE `objective_id` IS NOT NULL;--> statement-breakpoint
UPDATE `projects` SET `objective_id` = NULL WHERE `objective_id` IS NOT NULL;--> statement-breakpoint
UPDATE `work_items` SET `objective_id` = NULL WHERE `objective_id` IS NOT NULL;--> statement-breakpoint
CREATE TABLE `_previous_goals` AS SELECT * FROM `tedi_objectives`;--> statement-breakpoint
DROP TABLE `tedi_objectives`;--> statement-breakpoint
CREATE TABLE `tedi_objectives` (
	`id` text PRIMARY KEY,
	`tedi_id` text,
	`accountable_owner_type` text NOT NULL,
	`accountable_owner_id` text NOT NULL,
	`org_id` text NOT NULL,
	`purpose_charter_id` text,
	`title` text NOT NULL,
	`description` text,
	`approach` text,
	`success_criteria` text,
	`constraints` text,
	`type` text DEFAULT 'standing' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`risk_level` text DEFAULT 'medium' NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`linked_domains` text DEFAULT '[]',
	`gate_config` text DEFAULT '{}',
	`budget_config` text DEFAULT '{}',
	`progress` text DEFAULT '{}',
	`created_at` text NOT NULL,
	`updated_at` text,
	`completed_at` text,
	CONSTRAINT `fk_tedi_objectives_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_tedi_objectives_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `tedi_objectives` (
	`id`, `tedi_id`, `accountable_owner_type`, `accountable_owner_id`, `org_id`, `purpose_charter_id`,
	`title`, `description`, `approach`, `success_criteria`, `constraints`, `type`, `status`, `risk_level`,
	`priority`, `linked_domains`, `gate_config`, `budget_config`, `progress`, `created_at`, `updated_at`, `completed_at`
)
SELECT
	`id`, `tedi_id`, 'tedi', `tedi_id`, `org_id`, `purpose_charter_id`,
	`title`, `description`, `approach`, `success_criteria`, `constraints`, `type`, `status`, `risk_level`,
	`priority`, `linked_domains`, `gate_config`, `budget_config`, `progress`, `created_at`, `updated_at`, `completed_at`
FROM `_previous_goals`;--> statement-breakpoint
UPDATE `projects` SET `objective_id` = link.`objective_id`
FROM `_goal_owner_links` link WHERE link.`kind` = 'project' AND link.`id` = `projects`.`id`;--> statement-breakpoint
UPDATE `work_items` SET `objective_id` = link.`objective_id`
FROM `_goal_owner_links` link WHERE link.`kind` = 'work' AND link.`id` = `work_items`.`id`;--> statement-breakpoint
UPDATE `tedi_tasks` SET `objective_id` = link.`objective_id`
FROM `_goal_owner_links` link WHERE link.`kind` = 'task' AND link.`id` = `tedi_tasks`.`id`;--> statement-breakpoint
DROP TABLE `_goal_owner_links`;--> statement-breakpoint
DROP TABLE `_previous_goals`;--> statement-breakpoint
CREATE INDEX `idx_objectives_status_id` ON `tedi_objectives` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `idx_objectives_org_status_id` ON `tedi_objectives` (`org_id`,`status`,`id`);--> statement-breakpoint
CREATE INDEX `idx_objectives_purpose_charter` ON `tedi_objectives` (`purpose_charter_id`);--> statement-breakpoint
CREATE INDEX `idx_objectives_tedi_status` ON `tedi_objectives` (`tedi_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_objectives_tedi_type` ON `tedi_objectives` (`tedi_id`,`type`);
