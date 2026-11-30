CREATE TABLE `work_attempt_outcomes` (
	`id` text PRIMARY KEY,
	`org_id` text NOT NULL,
	`work_item_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`admission_id` text,
	`attempt_number` integer NOT NULL,
	`work_kind` text NOT NULL,
	`risk_level` text NOT NULL,
	`project_id` text,
	`size` text,
	`tags` text,
	`work_item_version` integer,
	`executor_type` text NOT NULL,
	`executor_id` text NOT NULL,
	`tool` text,
	`model` text,
	`effort` text,
	`decider` text,
	`tokens_in` integer,
	`tokens_out` integer,
	`cost_micros` integer,
	`estimated_cost_usd` real,
	`started_at` text NOT NULL,
	`finished_at` text NOT NULL,
	`wall_time_ms` integer,
	`outcome` text NOT NULL,
	`reworked_at` text,
	`metadata` text DEFAULT '{}' NOT NULL,
	CONSTRAINT `fk_work_attempt_outcomes_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_work_attempt_outcomes_attempt_id_work_attempts_id_fk` FOREIGN KEY (`attempt_id`) REFERENCES `work_attempts`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_work_attempt_outcome_item_org` FOREIGN KEY (`org_id`,`work_item_id`) REFERENCES `work_items`(`org_id`,`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_work_attempt_outcome_attempt` ON `work_attempt_outcomes` (`attempt_id`);--> statement-breakpoint
CREATE INDEX `idx_work_attempt_outcome_org_grouping` ON `work_attempt_outcomes` (`org_id`,`work_kind`,`tool`,`model`,`effort`);--> statement-breakpoint
CREATE INDEX `idx_work_attempt_outcome_org_finished` ON `work_attempt_outcomes` (`org_id`,`finished_at`);--> statement-breakpoint
CREATE INDEX `idx_work_attempt_outcome_work_item` ON `work_attempt_outcomes` (`org_id`,`work_item_id`);