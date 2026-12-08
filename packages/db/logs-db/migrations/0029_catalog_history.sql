-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "app_catalog_sync_logs" (
	"id" text PRIMARY KEY,
	"sync_type" text NOT NULL,
	"source" text,
	"started_at" text NOT NULL,
	"completed_at" text,
	"apps_discovered" integer DEFAULT 0,
	"apps_updated" integer DEFAULT 0,
	"apps_removed" integer DEFAULT 0,
	"apps_failed" integer DEFAULT 0,
	"status" text DEFAULT 'running',
	"error" text,
	"details" text
);
CREATE INDEX "idx_catalog_sync_logs_started" ON "app_catalog_sync_logs" ("started_at", "id");

-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "app_catalog_health_history" (
	"id" text PRIMARY KEY,
	"catalog_app_id" text NOT NULL,
	"checked_at" text NOT NULL,
	"status" text NOT NULL,
	"connect_time_ms" integer,
	"total_time_ms" integer,
	"transport_used" text,
	"auth_state" text,
	"server_version" text,
	"tool_count" integer,
	"resource_count" integer,
	"prompt_count" integer,
	"error_message" text,
	"error_class" text
);
CREATE INDEX "health_history_checked_idx" ON "app_catalog_health_history" ("checked_at", "id");
CREATE INDEX "health_history_app_checked_idx" ON "app_catalog_health_history" ("catalog_app_id", "checked_at");
