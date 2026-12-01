CREATE TABLE `billing_member_credit_notices` (
	`organization_id` text NOT NULL,
	`period_start` text NOT NULL,
	`user_id` text NOT NULL,
	`threshold` integer NOT NULL,
	`reached_at` text NOT NULL,
	`deliveries_planned_at` text,
	CONSTRAINT `billing_member_credit_notices_pk` PRIMARY KEY(`organization_id`, `period_start`, `user_id`, `threshold`),
	CONSTRAINT `fk_billing_member_credit_notices_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "chk_billing_member_credit_notice_threshold" CHECK("threshold" IN (80, 100))
);
--> statement-breakpoint
CREATE TABLE `billing_member_credit_top_ups` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`period_start` text NOT NULL,
	`user_id` text NOT NULL,
	`credits` integer NOT NULL,
	`granted_by` text NOT NULL,
	`reason` text,
	`idempotency_key` text NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	CONSTRAINT `fk_billing_member_credit_top_ups_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "chk_billing_member_credit_top_up_credits" CHECK("credits" > 0)
);
--> statement-breakpoint
ALTER TABLE `billing_accounts` ADD `default_member_cap_credits` integer;--> statement-breakpoint
ALTER TABLE `billing_credit_notice_deliveries` ADD `subject_key` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_billing_member_credit_notices_unplanned` ON `billing_member_credit_notices` (`reached_at`) WHERE "billing_member_credit_notices"."deliveries_planned_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_billing_member_credit_top_up_idempotency` ON `billing_member_credit_top_ups` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_billing_member_credit_top_up_member` ON `billing_member_credit_top_ups` (`organization_id`,`period_start`,`user_id`);--> statement-breakpoint
DROP INDEX `uniq_billing_credit_notice_delivery`;--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_billing_credit_notice_delivery` ON `billing_credit_notice_deliveries` (`organization_id`,`period_start`,`threshold`,`subject_key`,`channel`,`recipient_user_id`);