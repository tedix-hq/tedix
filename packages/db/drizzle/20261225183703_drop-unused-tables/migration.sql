-- tedix: destructive-reviewed Work-Item: 505b3df2-c8f4-4860-92b6-281b33363305
-- The summary triggers update learning_interaction_org_summaries on every
-- ledger write, so they go before the table.
DROP TRIGGER IF EXISTS `learning_interaction_org_summary_insert`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `learning_interaction_org_summary_delete`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `learning_interaction_org_summary_update`;--> statement-breakpoint
DROP INDEX `idx_plugin_events_org`;--> statement-breakpoint
DROP INDEX `idx_plugin_events_plugin`;--> statement-breakpoint
DROP INDEX `idx_plugin_events_tedi`;--> statement-breakpoint
DROP INDEX `idx_plugin_events_status`;--> statement-breakpoint
DROP INDEX `idx_plugin_events_type`;--> statement-breakpoint
DROP INDEX `idx_plugin_installs_org`;--> statement-breakpoint
DROP INDEX `idx_plugin_installs_plugin`;--> statement-breakpoint
DROP INDEX `idx_plugin_installs_tedi`;--> statement-breakpoint
DROP INDEX `idx_plugin_installs_status`;--> statement-breakpoint
DROP INDEX `idx_plugins_type`;--> statement-breakpoint
DROP INDEX `idx_plugins_status`;--> statement-breakpoint
DROP INDEX `idx_plugins_author`;--> statement-breakpoint
DROP INDEX `token_exchange_grants_org_issued_idx`;--> statement-breakpoint
DROP INDEX `token_exchange_grants_parent_idx`;--> statement-breakpoint
DROP TABLE `learning_interaction_org_summaries`;--> statement-breakpoint
DROP TABLE `tedi_plugin_events`;--> statement-breakpoint
DROP TABLE `tedi_plugin_installs`;--> statement-breakpoint
DROP TABLE `tedi_plugins`;--> statement-breakpoint
DROP TABLE `token_exchange_grants`;