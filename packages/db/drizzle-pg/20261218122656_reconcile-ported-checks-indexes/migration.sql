-- Reconcile D1 checks and partial indexes that never reached Postgres
-- (Work 72c09b06). The four checks are added in one statement first, so a row
-- that violates any of them rolls back all four before any index is built.
-- The agent_session_events indexes serve the body retention and backfill
-- sweeps; each builds CONCURRENTLY in its own chunk so session writes continue.
DO $$
BEGIN
  ALTER TABLE "graph_retrieval_evidence_archives" ADD CONSTRAINT "chk_graph_retrieval_evidence_archive" CHECK ("policy" IN ('benchmark', 'graduation') AND length("sha256") = 64 AND "bytes" > 0);
  ALTER TABLE "machine_tool_grants" ADD CONSTRAINT "chk_machine_tool_grants_bounds" CHECK (("command" IS NULL OR length("command") <= 500) AND ("folder" IS NULL OR length("folder") <= 40));
  ALTER TABLE "tedi_owner_permissions" ADD CONSTRAINT "chk_tedi_owner_permission_setting" CHECK ("setting" IN ('granted', 'removed'));
  ALTER TABLE "tedi_owner_permissions" ADD CONSTRAINT "chk_tedi_owner_permission_revision" CHECK ("revision" > 0);
END;
$$;--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_agent_session_events_body_retention" ON "agent_session_events" ("processed_at","id") WHERE "status" = 'processed' AND "body_archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_agent_session_events_body_backfill" ON "agent_session_events" ("processed_at","id") WHERE "status" = 'processed' AND "body_archived_at" IS NULL AND "body_r2_key" IS NULL;
