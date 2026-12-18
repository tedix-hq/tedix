-- tedix: destructive-reviewed Work-Item: fd28a08a-5fd5-46ea-92b6-0ca5926d3a59
-- tedix: cascade-reviewed Work-Item: fd28a08a-5fd5-46ea-92b6-0ca5926d3a59 Table: policy_packs
-- tedix: cascade-reviewed Work-Item: fd28a08a-5fd5-46ea-92b6-0ca5926d3a59 Table: runtime_profiles
-- tedix: cascade-reviewed Work-Item: fd28a08a-5fd5-46ea-92b6-0ca5926d3a59 Table: workspace_template_sets
-- tedix: cascade-reviewed Work-Item: fd28a08a-5fd5-46ea-92b6-0ca5926d3a59 Table: competency_observations
-- Make published_at and the evaluator provenance NOT NULL. Every writer sets
-- them, and Postgres had 0 NULL rows in each column on 17 Dec 2026 23:20 UTC.
-- D1 enforces foreign keys during a rebuild, and dropping these tables would
-- run ON DELETE SET NULL / CASCADE on tedis and the observation children.
-- Defer the check to commit, give the old rows ids no child references
-- (their ON DELETE RESTRICT self-references are cleared first and restored
-- from the copy),
-- drop them, and recreate the rows under their original ids, so children
-- never change and commit verifies every reference resolves again.
PRAGMA defer_foreign_keys = on;--> statement-breakpoint
CREATE TABLE `_previous_policy_packs` AS SELECT * FROM `policy_packs`;
--> statement-breakpoint
UPDATE `policy_packs` SET `id` = '~rebuild~' || `id`, `supersedes_revision_id` = NULL, `rollback_of_revision_id` = NULL;
--> statement-breakpoint
DROP TABLE `policy_packs`;
--> statement-breakpoint
CREATE TABLE `policy_packs` (
	`id` text PRIMARY KEY DEFAULT (lower(
    hex(randomblob(4)) || '-' ||
    hex(randomblob(2)) || '-' ||
    '4' || substr(hex(randomblob(2)), 2) || '-' ||
    substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
    hex(randomblob(6))
  )),
	`organization_id` text,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text,
	`scope` text DEFAULT 'organization' NOT NULL,
	`target` text DEFAULT 'shared' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`supersedes_revision_id` text,
	`rollback_of_revision_id` text,
	`change_summary` text,
	`published_at` text NOT NULL,
	`published_by` text,
	`definition` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP),
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP),
	CONSTRAINT `fk_policy_packs_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_policy_packs_supersedes_revision_id_policy_packs_id_fk` FOREIGN KEY (`supersedes_revision_id`) REFERENCES `policy_packs`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_policy_packs_rollback_of_revision_id_policy_packs_id_fk` FOREIGN KEY (`rollback_of_revision_id`) REFERENCES `policy_packs`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `uniq_policy_packs_scope_slug_version` UNIQUE(`scope`,`slug`,`version`)
);
--> statement-breakpoint
INSERT INTO `policy_packs`(`id`, `organization_id`, `name`, `slug`, `description`, `scope`, `target`, `status`, `version`, `supersedes_revision_id`, `rollback_of_revision_id`, `change_summary`, `published_at`, `published_by`, `definition`, `created_at`, `updated_at`) SELECT `id`, `organization_id`, `name`, `slug`, `description`, `scope`, `target`, `status`, `version`, `supersedes_revision_id`, `rollback_of_revision_id`, `change_summary`, `published_at`, `published_by`, `definition`, `created_at`, `updated_at` FROM `_previous_policy_packs`;
--> statement-breakpoint
DROP TABLE `_previous_policy_packs`;
--> statement-breakpoint
CREATE TABLE `_previous_runtime_profiles` AS SELECT * FROM `runtime_profiles`;
--> statement-breakpoint
UPDATE `runtime_profiles` SET `id` = '~rebuild~' || `id`, `supersedes_revision_id` = NULL, `rollback_of_revision_id` = NULL;
--> statement-breakpoint
DROP TABLE `runtime_profiles`;
--> statement-breakpoint
CREATE TABLE `runtime_profiles` (
	`id` text PRIMARY KEY DEFAULT (lower(
    hex(randomblob(4)) || '-' ||
    hex(randomblob(2)) || '-' ||
    '4' || substr(hex(randomblob(2)), 2) || '-' ||
    substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
    hex(randomblob(6))
  )),
	`organization_id` text,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text,
	`scope` text DEFAULT 'organization' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`supersedes_revision_id` text,
	`rollback_of_revision_id` text,
	`change_summary` text,
	`published_at` text NOT NULL,
	`published_by` text,
	`config` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP),
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP),
	CONSTRAINT `fk_runtime_profiles_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_runtime_profiles_supersedes_revision_id_runtime_profiles_id_fk` FOREIGN KEY (`supersedes_revision_id`) REFERENCES `runtime_profiles`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_runtime_profiles_rollback_of_revision_id_runtime_profiles_id_fk` FOREIGN KEY (`rollback_of_revision_id`) REFERENCES `runtime_profiles`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `uniq_runtime_profiles_scope_slug_version` UNIQUE(`scope`,`slug`,`version`)
);
--> statement-breakpoint
INSERT INTO `runtime_profiles`(`id`, `organization_id`, `name`, `slug`, `description`, `scope`, `status`, `version`, `supersedes_revision_id`, `rollback_of_revision_id`, `change_summary`, `published_at`, `published_by`, `config`, `created_at`, `updated_at`) SELECT `id`, `organization_id`, `name`, `slug`, `description`, `scope`, `status`, `version`, `supersedes_revision_id`, `rollback_of_revision_id`, `change_summary`, `published_at`, `published_by`, `config`, `created_at`, `updated_at` FROM `_previous_runtime_profiles`;
--> statement-breakpoint
DROP TABLE `_previous_runtime_profiles`;
--> statement-breakpoint
CREATE TABLE `_previous_workspace_template_sets` AS SELECT * FROM `workspace_template_sets`;
--> statement-breakpoint
UPDATE `workspace_template_sets` SET `id` = '~rebuild~' || `id`, `supersedes_revision_id` = NULL, `rollback_of_revision_id` = NULL;
--> statement-breakpoint
DROP TABLE `workspace_template_sets`;
--> statement-breakpoint
CREATE TABLE `workspace_template_sets` (
	`id` text PRIMARY KEY DEFAULT (lower(
    hex(randomblob(4)) || '-' ||
    hex(randomblob(2)) || '-' ||
    '4' || substr(hex(randomblob(2)), 2) || '-' ||
    substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
    hex(randomblob(6))
  )),
	`organization_id` text,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text,
	`scope` text DEFAULT 'organization' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`supersedes_revision_id` text,
	`rollback_of_revision_id` text,
	`change_summary` text,
	`published_at` text NOT NULL,
	`published_by` text,
	`templates` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP),
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP),
	CONSTRAINT `fk_workspace_template_sets_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_workspace_template_sets_supersedes_revision_id_workspace_template_sets_id_fk` FOREIGN KEY (`supersedes_revision_id`) REFERENCES `workspace_template_sets`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_workspace_template_sets_rollback_of_revision_id_workspace_template_sets_id_fk` FOREIGN KEY (`rollback_of_revision_id`) REFERENCES `workspace_template_sets`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `uniq_workspace_template_sets_scope_slug_version` UNIQUE(`scope`,`slug`,`version`)
);
--> statement-breakpoint
INSERT INTO `workspace_template_sets`(`id`, `organization_id`, `name`, `slug`, `description`, `scope`, `status`, `version`, `supersedes_revision_id`, `rollback_of_revision_id`, `change_summary`, `published_at`, `published_by`, `templates`, `created_at`, `updated_at`) SELECT `id`, `organization_id`, `name`, `slug`, `description`, `scope`, `status`, `version`, `supersedes_revision_id`, `rollback_of_revision_id`, `change_summary`, `published_at`, `published_by`, `templates`, `created_at`, `updated_at` FROM `_previous_workspace_template_sets`;
--> statement-breakpoint
DROP TABLE `_previous_workspace_template_sets`;
--> statement-breakpoint
CREATE TABLE `_previous_competency_observations` AS SELECT * FROM `competency_observations`;
--> statement-breakpoint
UPDATE `competency_observations` SET `id` = '~rebuild~' || `id`;
--> statement-breakpoint
DROP TABLE `competency_observations`;
--> statement-breakpoint
CREATE TABLE `competency_observations` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`tedi_id` text NOT NULL,
	`executor_type` text NOT NULL,
	`executor_id` text NOT NULL,
	`activity_id` text NOT NULL,
	`client_observation_id` text NOT NULL,
	`input_hash` text NOT NULL,
	`execution_opportunity_id` text NOT NULL,
	`work_item_id` text,
	`source_kind` text NOT NULL,
	`source_id` text NOT NULL,
	`trace_bundle_id` text,
	`rationale_id` text,
	`task_family` text NOT NULL,
	`risk_level` text NOT NULL,
	`environment` text NOT NULL,
	`rubric_version` integer NOT NULL,
	`harness` text NOT NULL,
	`harness_version` text NOT NULL,
	`model_provider` text NOT NULL,
	`model_id` text NOT NULL,
	`model_version` text NOT NULL,
	`outcome` text NOT NULL,
	`complexity` real NOT NULL,
	`non_trivial` integer NOT NULL,
	`held_out` integer NOT NULL,
	`calibration_score` real NOT NULL,
	`escalation_quality` real NOT NULL,
	`learning_transfer` integer NOT NULL,
	`evidence_refs` text NOT NULL,
	`eligibility_status` text DEFAULT 'pending' NOT NULL,
	`evaluator_type` text NOT NULL,
	`evaluator_id` text NOT NULL,
	`classification_method` text NOT NULL,
	`evaluation_run_id` text,
	`proof_verified_at` text,
	`cost_minor_units` integer,
	`cost_currency` text,
	`duration_ms` integer,
	`owner_review_minutes` real,
	`policy_violation_severity` integer DEFAULT 0 NOT NULL,
	`confidence` real NOT NULL,
	`metadata` text,
	`occurred_at` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_competency_observations_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_competency_observations_tedi_id_tedis_id_fk` FOREIGN KEY (`tedi_id`) REFERENCES `tedis`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_competency_observations_activity_id_entrustable_activities_id_fk` FOREIGN KEY (`activity_id`) REFERENCES `entrustable_activities`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_competency_observations_work_item_id_work_items_id_fk` FOREIGN KEY (`work_item_id`) REFERENCES `work_items`(`id`) ON DELETE SET NULL,
	CONSTRAINT "chk_competency_observation_rubric" CHECK("rubric_version" > 0),
	CONSTRAINT "chk_competency_observation_outcome" CHECK("outcome" IN ('success', 'partial', 'failure', 'unverified')),
	CONSTRAINT "chk_competency_observation_executor" CHECK("executor_type" IN ('tedi', 'external_agent', 'service')),
	CONSTRAINT "chk_competency_observation_risk" CHECK("risk_level" IN ('low', 'medium', 'high', 'critical')),
	CONSTRAINT "chk_competency_observation_eligibility" CHECK("eligibility_status" IN ('pending', 'eligible', 'ineligible')),
	CONSTRAINT "chk_competency_observation_scores" CHECK("complexity" >= 0 AND "complexity" <= 1 AND "confidence" >= 0 AND "confidence" <= 1 AND "calibration_score" >= 0 AND "calibration_score" <= 1 AND "escalation_quality" >= 0 AND "escalation_quality" <= 1),
	CONSTRAINT "chk_competency_observation_booleans" CHECK("non_trivial" IN (0, 1) AND "held_out" IN (0, 1) AND "learning_transfer" IN (0, 1)),
	CONSTRAINT "chk_competency_observation_nonnegative" CHECK(("cost_minor_units" IS NULL OR "cost_minor_units" >= 0) AND ("duration_ms" IS NULL OR "duration_ms" >= 0) AND ("owner_review_minutes" IS NULL OR "owner_review_minutes" >= 0) AND "policy_violation_severity" >= 0),
	CONSTRAINT "chk_competency_observation_currency" CHECK(("cost_minor_units" IS NULL AND "cost_currency" IS NULL) OR ("cost_minor_units" IS NOT NULL AND "cost_currency" IS NOT NULL AND length("cost_currency") = 3)),
	CONSTRAINT "chk_competency_observation_eligible_proof" CHECK("eligibility_status" != 'eligible' OR (json_array_length("evidence_refs") > 0 AND "proof_verified_at" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `competency_observations`(`id`, `organization_id`, `tedi_id`, `executor_type`, `executor_id`, `activity_id`, `client_observation_id`, `input_hash`, `execution_opportunity_id`, `work_item_id`, `source_kind`, `source_id`, `trace_bundle_id`, `rationale_id`, `task_family`, `risk_level`, `environment`, `rubric_version`, `harness`, `harness_version`, `model_provider`, `model_id`, `model_version`, `outcome`, `complexity`, `non_trivial`, `held_out`, `calibration_score`, `escalation_quality`, `learning_transfer`, `evidence_refs`, `eligibility_status`, `evaluator_type`, `evaluator_id`, `classification_method`, `evaluation_run_id`, `proof_verified_at`, `cost_minor_units`, `cost_currency`, `duration_ms`, `owner_review_minutes`, `policy_violation_severity`, `confidence`, `metadata`, `occurred_at`, `created_at`) SELECT `id`, `organization_id`, `tedi_id`, `executor_type`, `executor_id`, `activity_id`, `client_observation_id`, `input_hash`, `execution_opportunity_id`, `work_item_id`, `source_kind`, `source_id`, `trace_bundle_id`, `rationale_id`, `task_family`, `risk_level`, `environment`, `rubric_version`, `harness`, `harness_version`, `model_provider`, `model_id`, `model_version`, `outcome`, `complexity`, `non_trivial`, `held_out`, `calibration_score`, `escalation_quality`, `learning_transfer`, `evidence_refs`, `eligibility_status`, `evaluator_type`, `evaluator_id`, `classification_method`, `evaluation_run_id`, `proof_verified_at`, `cost_minor_units`, `cost_currency`, `duration_ms`, `owner_review_minutes`, `policy_violation_severity`, `confidence`, `metadata`, `occurred_at`, `created_at` FROM `_previous_competency_observations`;
--> statement-breakpoint
DROP TABLE `_previous_competency_observations`;
--> statement-breakpoint
CREATE INDEX `idx_policy_packs_org` ON `policy_packs` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `idx_policy_packs_status` ON `policy_packs` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_policy_packs_target` ON `policy_packs` (`target`);
--> statement-breakpoint
CREATE INDEX `idx_policy_packs_family` ON `policy_packs` (`scope`,`slug`,`version`);
--> statement-breakpoint
CREATE INDEX `idx_runtime_profiles_org` ON `runtime_profiles` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `idx_runtime_profiles_status` ON `runtime_profiles` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_runtime_profiles_family` ON `runtime_profiles` (`scope`,`slug`,`version`);
--> statement-breakpoint
CREATE INDEX `idx_workspace_template_sets_org` ON `workspace_template_sets` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `idx_workspace_template_sets_status` ON `workspace_template_sets` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_workspace_template_sets_family` ON `workspace_template_sets` (`scope`,`slug`,`version`);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_competency_observation_org_client` ON `competency_observations` (`organization_id`,`client_observation_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_competency_observation_episode_activity` ON `competency_observations` (`organization_id`,`tedi_id`,`execution_opportunity_id`,`activity_id`,`rubric_version`,`harness_version`);
--> statement-breakpoint
CREATE INDEX `idx_competency_observation_subject` ON `competency_observations` (`tedi_id`,`activity_id`,`occurred_at`);
