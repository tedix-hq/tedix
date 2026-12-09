-- tedix: destructive-reviewed Work-Item: fa9060ee-71a8-4832-92e6-65a432003851
-- Wave 1C: drop the leftover items, jobs, app_templates and
-- memory_fact_citation_backfills tables. widget_events is rebuilt first
-- without its items foreign key, so dropping items cannot null item_id:
-- every event row and historical item ID is copied unchanged.
CREATE TABLE `__new_widget_events` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`app_id` text NOT NULL,
	`session_id` text NOT NULL,
	`event_type` text NOT NULL,
	`item_id` text,
	`item_position` integer,
	`widget_key` text,
	`display_mode` text,
	`metadata` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP),
	CONSTRAINT `fk_widget_events_organization_id_organizations_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_widget_events_app_id_apps_id_fk` FOREIGN KEY (`app_id`) REFERENCES `apps`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_widget_events`(`id`, `organization_id`, `app_id`, `session_id`, `event_type`, `item_id`, `item_position`, `widget_key`, `display_mode`, `metadata`, `created_at`) SELECT `id`, `organization_id`, `app_id`, `session_id`, `event_type`, `item_id`, `item_position`, `widget_key`, `display_mode`, `metadata`, `created_at` FROM `widget_events`;--> statement-breakpoint
DROP TABLE `widget_events`;--> statement-breakpoint
ALTER TABLE `__new_widget_events` RENAME TO `widget_events`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_items_vertical`;--> statement-breakpoint
CREATE INDEX `idx_widget_events_org` ON `widget_events` (`organization_id`);--> statement-breakpoint
CREATE INDEX `idx_widget_events_app` ON `widget_events` (`app_id`);--> statement-breakpoint
CREATE INDEX `idx_widget_events_session` ON `widget_events` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_widget_events_type` ON `widget_events` (`event_type`);--> statement-breakpoint
CREATE INDEX `idx_widget_events_widget` ON `widget_events` (`widget_key`);--> statement-breakpoint
CREATE INDEX `idx_widget_events_created` ON `widget_events` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_widget_events_item` ON `widget_events` (`item_id`);--> statement-breakpoint
DROP TABLE `items`;--> statement-breakpoint
DROP TABLE `jobs`;--> statement-breakpoint
DROP TABLE `app_templates`;--> statement-breakpoint
-- Link any consolidated fact the retired backfill had not reached; the
-- memory_facts triggers keep every later write linked.
INSERT OR IGNORE INTO memory_fact_citations(organization_id, cited_fact_id, consolidated_fact_id)
SELECT f.organization_id, json_extract(citation.value, '$.id'), f.id
FROM memory_facts f, json_each(f.metadata, '$.consolidation.evidence.sources') citation
WHERE f.source IN ('consolidation://observation', 'consolidation://standing_summary')
 AND json_type(f.metadata, '$.consolidation.evidence.sources') = 'array'
 AND citation.type = 'object' AND json_type(citation.value, '$.id') = 'text';--> statement-breakpoint
DROP TABLE `memory_fact_citation_backfills`;