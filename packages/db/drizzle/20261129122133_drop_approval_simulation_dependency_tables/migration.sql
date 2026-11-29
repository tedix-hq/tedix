-- tedix: destructive-reviewed Work-Item: cd5cd33d-70fa-42e8-9c57-deb3b1458e6f
-- Main D1 audit 558c0e38 found 0 rows in tedi_approval_simulations and
-- tedi_approval_dependency_events (writers called only by tests).
-- tedi_approval_execution_receipts rows are preserved while removing simulation_id.
CREATE TABLE `__new_tedi_approval_execution_receipts` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`approval_request_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`canonical_input_hash` text NOT NULL,
	`record_hash` text NOT NULL,
	`baseline_fence_outcome` text NOT NULL,
	`outcome` text NOT NULL,
	`observed_result` text,
	`observed_error` text,
	`provider_receipt_refs` text NOT NULL,
	`executed_at` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_tedi_approval_execution_receipts_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_tedi_approval_execution_receipts_approval_request_id_tedi_approval_requests_id_fk` FOREIGN KEY (`approval_request_id`) REFERENCES `tedi_approval_requests`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_tedi_approval_execution_receipts`(`id`, `organization_id`, `approval_request_id`, `idempotency_key`, `canonical_input_hash`, `record_hash`, `baseline_fence_outcome`, `outcome`, `observed_result`, `observed_error`, `provider_receipt_refs`, `executed_at`, `created_at`) SELECT `id`, `organization_id`, `approval_request_id`, `idempotency_key`, `canonical_input_hash`, `record_hash`, `baseline_fence_outcome`, `outcome`, `observed_result`, `observed_error`, `provider_receipt_refs`, `executed_at`, `created_at` FROM `tedi_approval_execution_receipts`;--> statement-breakpoint
DROP TABLE `tedi_approval_execution_receipts`;--> statement-breakpoint
ALTER TABLE `__new_tedi_approval_execution_receipts` RENAME TO `tedi_approval_execution_receipts`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_approval_dependency_dependent_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_approval_dependency_prerequisite`;--> statement-breakpoint
DROP INDEX IF EXISTS `uniq_approval_dependency_invalidation`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_approval_simulations_request_created`;--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_approval_execution_receipt_idempotency` ON `tedi_approval_execution_receipts` (`organization_id`,`approval_request_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_approval_execution_receipts_request_executed` ON `tedi_approval_execution_receipts` (`organization_id`,`approval_request_id`,`executed_at`);--> statement-breakpoint
DROP TABLE `tedi_approval_dependency_events`;--> statement-breakpoint
DROP TABLE `tedi_approval_simulations`;