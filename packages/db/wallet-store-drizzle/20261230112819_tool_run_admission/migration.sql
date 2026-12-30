ALTER TABLE `wallet_events` ADD `tool_run_micro_credits` integer;--> statement-breakpoint
ALTER TABLE `wallet_events` ADD `tool_run_cap_reset` integer DEFAULT false NOT NULL;