-- tedix: destructive-reviewed Work-Item: cc7e11dd-1721-43e2-ac4f-98665af67794
-- Mirrors the core store: five columns no code reads or writes.
DROP INDEX `idx_work_items_metadata_executor`;--> statement-breakpoint
ALTER TABLE `tenant_tool_policy_mount_revisions` DROP COLUMN `retired_unknown_sequence`;--> statement-breakpoint
ALTER TABLE `tedis` DROP COLUMN `placement_id`;--> statement-breakpoint
ALTER TABLE `work_items` DROP COLUMN `metadata_executor`;--> statement-breakpoint
ALTER TABLE `billing_accounts` DROP COLUMN `grace_ends_at`;--> statement-breakpoint
ALTER TABLE `billing_service_rate_cards` DROP COLUMN `provider_endpoint`;
