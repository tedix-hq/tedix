-- tedix: destructive-reviewed Work-Item: fa9060ee-71a8-4832-92e6-65a432003851
-- Wave 1C: drop the leftover items, jobs, app_templates and
-- memory_fact_citation_backfills tables. widget_events keeps every row and
-- item_id; only its items foreign key goes. Citation links are already
-- complete: 20261127014903_lane5-memory-guards rebuilt them for every
-- organization and its triggers keep them current.
ALTER TABLE "widget_events" DROP CONSTRAINT "widget_events_item_id_items_id_fk";--> statement-breakpoint
DROP TABLE "app_templates";--> statement-breakpoint
DROP TABLE "items";--> statement-breakpoint
DROP TABLE "jobs";--> statement-breakpoint
DROP TABLE "memory_fact_citation_backfills";