DROP INDEX `health_history_app_checked_idx`;--> statement-breakpoint
CREATE INDEX `health_history_app_checked_idx` ON `app_catalog_health_history` (`catalog_app_id`,`checked_at`,`status`);