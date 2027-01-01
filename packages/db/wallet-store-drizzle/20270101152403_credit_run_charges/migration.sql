ALTER TABLE `wallet_events` ADD `reported_usage` text;--> statement-breakpoint
ALTER TABLE `wallet_events` ADD `estimated_credits` integer;--> statement-breakpoint
ALTER TABLE `wallet_events` ADD `settled_at` integer;--> statement-breakpoint
CREATE INDEX `wallet_events_settled` ON `wallet_events` (`settled_at`);