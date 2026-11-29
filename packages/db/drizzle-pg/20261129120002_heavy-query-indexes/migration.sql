-- Hot reads on the shared Postgres (PlanetScale Insights, 2026-11-29). Each
-- index builds CONCURRENTLY in its own chunk so writes to these busy tables
-- continue during the build.
-- Partial predicates are spelled as pg_get_indexdef prints them so the guarded
-- core-copy rollout can verify each created index definition.
-- agent_session_requests: hasUnfiledRequests/listUnfiledRequests walked every
--   request of the owner (~52k rows/call, 5.4k calls/day); ports the D1
--   partial index so only open, unfiled rows are probed against the pending
--   learning-event index (idx_learning_event_pending_filing, already present).
-- audit_delivery_outbox: readAuditStores runs every Postgres audit read
--   against the outbox too, and the drain ranks each organization's rows by
--   (timestamp, id). The global (timestamp, id) poll order is
--   idx_audit_delivery_outbox_timestamp_id from 20261129095736.
-- audit_events: actor-filtered audit reads (PlanetScale recommendation #16).
-- memory_facts: findFactBySourceHash dedup before each learned fact (~32k
--   rows/call, p99 4 s); ports the D1 partial index (recommendation #17).
-- tedi_call_costs: settlement reads the sequence head and walks sequence
--   ranges each tick (~749k and ~424k rows/call; recommendation #14).
CREATE INDEX CONCURRENTLY "idx_agent_session_requests_open_unfiled" ON "agent_session_requests" ("organization_id","user_id","source_at") WHERE ("project_id" IS NULL) AND ("status" <> ALL (ARRAY['done'::text, 'cancelled'::text]));--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_audit_delivery_outbox_org_timestamp_id" ON "audit_delivery_outbox" ("organization_id","timestamp","id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_audit_delivery_outbox_org_actor_timestamp" ON "audit_delivery_outbox" ("organization_id","actor_id","timestamp");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_audit_events_org_actor_timestamp" ON "audit_events" ("organization_id","actor_id","timestamp");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_source_hash" ON "memory_facts" ("organization_id","source_hash") WHERE ("source_hash" IS NOT NULL);--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_call_costs_sequence" ON "tedi_call_costs" ("sequence");