DROP INDEX IF EXISTS `idx_call_costs_created`;--> statement-breakpoint
CREATE INDEX `idx_call_costs_created_id` ON `tedi_call_costs` (`created_at`,`id`);