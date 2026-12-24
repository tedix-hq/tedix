CREATE TABLE `wallet_member_key_usage` (
	`idempotency_key` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`period_start` text NOT NULL,
	`credits` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `wallet_member_key_usage_period` ON `wallet_member_key_usage` (`period_start`,`user_id`);