-- tedix: destructive-reviewed Work-Item: f83f3a2e-b299-40ce-8794-6cd4996067c4
-- Tighten columns whose NULL only meant "row predates the column". Production
-- had 0 NULL rows in each column on D1 and Postgres on 17 Dec 2026, and 0
-- non-empty certification_evidence_refs values. Each rebuild copies every
-- column and row, then recreates the table's indexes. No foreign key
-- references users, harness_versions, trace_bundles, harness_eval_results,
-- harness_eval_runs or tenant_bundles. DROP TABLE removes the users triggers,
-- so they are recreated below with their original definitions.
CREATE TABLE `__new_users` (
	`id` text PRIMARY KEY,
	`email` text NOT NULL CONSTRAINT `uniq_users_email` UNIQUE,
	`name` text,
	`avatar_url` text,
	`profile_revision` integer DEFAULT 1 NOT NULL,
	`metadata` text,
	`last_login_at` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP),
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_users`(`id`, `email`, `name`, `avatar_url`, `profile_revision`, `metadata`, `last_login_at`, `created_at`, `updated_at`) SELECT `id`, `email`, `name`, `avatar_url`, `profile_revision`, `metadata`, `last_login_at`, `created_at`, `updated_at` FROM `users`;--> statement-breakpoint
DROP TABLE `users`;--> statement-breakpoint
ALTER TABLE `__new_users` RENAME TO `users`;--> statement-breakpoint
CREATE TABLE `__new_harness_eval_results` (
	`id` text PRIMARY KEY,
	`harness_version_id` text NOT NULL,
	`tedi_id` text NOT NULL,
	`org_id` text NOT NULL,
	`score` real NOT NULL,
	`gates` text DEFAULT '{}' NOT NULL,
	`passed` integer DEFAULT false NOT NULL,
	`lane` text,
	`task_set_id` text,
	`metadata` text,
	`archive_body_sha256` text,
	`archive_body_bytes` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_harness_eval_results_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_harness_eval_results_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_harness_eval_results`(`id`, `harness_version_id`, `tedi_id`, `org_id`, `score`, `gates`, `passed`, `lane`, `task_set_id`, `metadata`, `archive_body_sha256`, `archive_body_bytes`, `created_at`) SELECT `id`, `harness_version_id`, `tedi_id`, `org_id`, `score`, `gates`, `passed`, `lane`, `task_set_id`, `metadata`, `archive_body_sha256`, `archive_body_bytes`, `created_at` FROM `harness_eval_results`;--> statement-breakpoint
DROP TABLE `harness_eval_results`;--> statement-breakpoint
ALTER TABLE `__new_harness_eval_results` RENAME TO `harness_eval_results`;--> statement-breakpoint
CREATE TABLE `__new_harness_eval_runs` (
	`id` text PRIMARY KEY,
	`harness_version_id` text NOT NULL,
	`tedi_id` text NOT NULL,
	`org_id` text NOT NULL,
	`lane` text NOT NULL,
	`task_set_id` text NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`passed` integer DEFAULT 0 NOT NULL,
	`failed` integer DEFAULT 0 NOT NULL,
	`mean_score` real DEFAULT 0 NOT NULL,
	`eligible` integer DEFAULT false NOT NULL,
	`report` text,
	`metadata` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_harness_eval_runs_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_harness_eval_runs_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_harness_eval_runs`(`id`, `harness_version_id`, `tedi_id`, `org_id`, `lane`, `task_set_id`, `total`, `passed`, `failed`, `mean_score`, `eligible`, `report`, `metadata`, `created_at`) SELECT `id`, `harness_version_id`, `tedi_id`, `org_id`, `lane`, `task_set_id`, `total`, `passed`, `failed`, `mean_score`, `eligible`, `report`, `metadata`, `created_at` FROM `harness_eval_runs`;--> statement-breakpoint
DROP TABLE `harness_eval_runs`;--> statement-breakpoint
ALTER TABLE `__new_harness_eval_runs` RENAME TO `harness_eval_runs`;--> statement-breakpoint
CREATE TABLE `__new_harness_versions` (
	`id` text PRIMARY KEY,
	`tedi_id` text NOT NULL,
	`org_id` text NOT NULL,
	`version` text NOT NULL,
	`runtime_kind` text,
	`components` text DEFAULT '{}' NOT NULL,
	`parent_version_id` text,
	`reason` text,
	`artifact_commit_sha` text,
	`trace_safety_policy_id` text,
	`promotion_status` text DEFAULT 'proposed' NOT NULL,
	`metadata` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_harness_versions_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_harness_versions_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_harness_versions`(`id`, `tedi_id`, `org_id`, `version`, `runtime_kind`, `components`, `parent_version_id`, `reason`, `artifact_commit_sha`, `trace_safety_policy_id`, `promotion_status`, `metadata`, `created_at`) SELECT `id`, `tedi_id`, `org_id`, `version`, `runtime_kind`, `components`, `parent_version_id`, `reason`, `artifact_commit_sha`, `trace_safety_policy_id`, `promotion_status`, `metadata`, `created_at` FROM `harness_versions`;--> statement-breakpoint
DROP TABLE `harness_versions`;--> statement-breakpoint
ALTER TABLE `__new_harness_versions` RENAME TO `harness_versions`;--> statement-breakpoint
CREATE TABLE `__new_trace_bundles` (
	`id` text PRIMARY KEY,
	`tedi_id` text NOT NULL,
	`org_id` text NOT NULL,
	`conversation_id` text,
	`run_id` text NOT NULL,
	`harness_version_id` text NOT NULL,
	`event_ids` text DEFAULT '[]' NOT NULL,
	`rationale_record_ids` text DEFAULT '[]' NOT NULL,
	`artifact_ids` text DEFAULT '[]' NOT NULL,
	`eval_result_id` text,
	`bundle_uri` text,
	`summary` text,
	`outcome` text,
	`metadata` text,
	`archive_body_sha256` text,
	`archive_body_bytes` integer,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_trace_bundles_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_trace_bundles_org_id_organizations_id_fk` FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_trace_bundles`(`id`, `tedi_id`, `org_id`, `conversation_id`, `run_id`, `harness_version_id`, `event_ids`, `rationale_record_ids`, `artifact_ids`, `eval_result_id`, `bundle_uri`, `summary`, `outcome`, `metadata`, `archive_body_sha256`, `archive_body_bytes`, `created_at`) SELECT `id`, `tedi_id`, `org_id`, `conversation_id`, `run_id`, `harness_version_id`, `event_ids`, `rationale_record_ids`, `artifact_ids`, `eval_result_id`, `bundle_uri`, `summary`, `outcome`, `metadata`, `archive_body_sha256`, `archive_body_bytes`, `created_at` FROM `trace_bundles`;--> statement-breakpoint
DROP TABLE `trace_bundles`;--> statement-breakpoint
ALTER TABLE `__new_trace_bundles` RENAME TO `trace_bundles`;--> statement-breakpoint
CREATE TABLE `__new_tenant_bundles` (
	`id` text PRIMARY KEY,
	`slug` text NOT NULL,
	`version` integer NOT NULL,
	`r2_prefix` text NOT NULL,
	`main_module` text NOT NULL,
	`etag` text NOT NULL,
	`modules_json` text NOT NULL,
	`source_revision` text,
	`is_active` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	`deployed_at` text NOT NULL,
	`deployed_by` text,
	`summary` text,
	CONSTRAINT `tenant_bundles_slug_version_unique` UNIQUE(`slug`,`version`)
);
--> statement-breakpoint
INSERT INTO `__new_tenant_bundles`(`id`, `slug`, `version`, `r2_prefix`, `main_module`, `etag`, `modules_json`, `source_revision`, `is_active`, `created_at`, `deployed_at`, `deployed_by`, `summary`) SELECT `id`, `slug`, `version`, `r2_prefix`, `main_module`, `etag`, `modules_json`, `source_revision`, `is_active`, `created_at`, `deployed_at`, `deployed_by`, `summary` FROM `tenant_bundles`;--> statement-breakpoint
DROP TABLE `tenant_bundles`;--> statement-breakpoint
ALTER TABLE `__new_tenant_bundles` RENAME TO `tenant_bundles`;--> statement-breakpoint
CREATE INDEX `idx_users_email` ON `users` (`email`);--> statement-breakpoint
CREATE INDEX `idx_users_last_login` ON `users` (`last_login_at`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_results_version` ON `harness_eval_results` (`harness_version_id`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_results_tedi_created` ON `harness_eval_results` (`tedi_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_results_org` ON `harness_eval_results` (`org_id`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_results_created` ON `harness_eval_results` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_runs_version` ON `harness_eval_runs` (`harness_version_id`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_runs_tedi_created` ON `harness_eval_runs` (`tedi_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_runs_org` ON `harness_eval_runs` (`org_id`);--> statement-breakpoint
CREATE INDEX `idx_harness_eval_runs_created` ON `harness_eval_runs` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_harness_versions_tedi_created` ON `harness_versions` (`tedi_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_harness_versions_tedi_status` ON `harness_versions` (`tedi_id`,`promotion_status`);--> statement-breakpoint
CREATE INDEX `idx_harness_versions_org` ON `harness_versions` (`org_id`);--> statement-breakpoint
CREATE INDEX `idx_trace_bundles_tedi_run` ON `trace_bundles` (`tedi_id`,`run_id`);--> statement-breakpoint
CREATE INDEX `idx_trace_bundles_tedi_created` ON `trace_bundles` (`tedi_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_trace_bundles_org` ON `trace_bundles` (`org_id`);--> statement-breakpoint
CREATE INDEX `idx_trace_bundles_created` ON `trace_bundles` (`created_at`);--> statement-breakpoint
CREATE INDEX `tenant_bundles_slug_active_idx` ON `tenant_bundles` (`slug`,`is_active`);--> statement-breakpoint
ALTER TABLE `learning_improvement_proposals` DROP COLUMN `certification_evidence_refs`;
--> statement-breakpoint
CREATE TRIGGER `sync_user_profile_to_memberships`
AFTER UPDATE OF `name`, `avatar_url` ON `users`
FOR EACH ROW
BEGIN
	UPDATE `organization_members`
	SET
		`name` = NEW.`name`,
		`avatar_url` = NEW.`avatar_url`,
		`updated_at` = NEW.`updated_at`
	WHERE `user_id` = NEW.`id`;
END;--> statement-breakpoint
CREATE TRIGGER auth_context_cache_users_insert
AFTER INSERT ON users
BEGIN
  UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 1;
END;--> statement-breakpoint
CREATE TRIGGER auth_context_cache_users_update
AFTER UPDATE OF id, email, name ON users
BEGIN
  UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 1;
END;--> statement-breakpoint
CREATE TRIGGER auth_context_cache_users_delete
AFTER DELETE ON users
BEGIN
  UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 1;
END;--> statement-breakpoint
CREATE TRIGGER identity_routing_users_insert AFTER INSERT ON users
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;--> statement-breakpoint
CREATE TRIGGER identity_routing_users_update AFTER UPDATE OF id, email, name ON users
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;--> statement-breakpoint
CREATE TRIGGER identity_routing_users_delete AFTER DELETE ON users
BEGIN
 UPDATE auth_context_cache_state SET version = lower(hex(randomblob(16))) WHERE id = 2;
END;
