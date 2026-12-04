-- Logs database schema, rendered by scripts/logs-db-schema.ts.
-- Log tables without foreign keys, plus logs-local metadata.
CREATE TABLE "agent_session_events" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"harness" text NOT NULL,
	"session_key" text NOT NULL,
	"repository" text,
	"kind" text NOT NULL,
	"source_at" text NOT NULL,
	"sequence" integer NOT NULL,
	"body" text NOT NULL,
	"body_r2_key" text,
	"activity" text
);
CREATE INDEX "idx_agent_session_events_org_user_source_at" ON "agent_session_events" ("organization_id", "user_id", "source_at", "id");
CREATE TRIGGER "agent_session_events_organization_purge_insert" BEFORE INSERT ON "agent_session_events" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
CREATE TRIGGER "agent_session_events_organization_purge_update" BEFORE UPDATE ON "agent_session_events" WHEN EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.organization_id) BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;
