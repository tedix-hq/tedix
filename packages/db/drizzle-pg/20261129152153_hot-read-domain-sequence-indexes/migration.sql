-- Hot reads on the shared Postgres (PlanetScale Insights, 2026-11-29). Each
-- index builds CONCURRENTLY in its own chunk so writes to these busy tables
-- continue during the build.
-- Partial predicates are spelled as pg_get_indexdef prints them so the guarded
-- core-copy rollout can verify each created index definition.
-- memory_facts: countLinkableSameDomainFacts reads a domain's newest live facts
--   (~29k rows/call, p99 4 s). idx_memory_facts_org_domain_live keys
--   archived_at and valid_to before created_at, and IS NULL is no equality
--   pathkey, so Postgres sorted every live fact of the domain. The ascending
--   key scanned backward serves ORDER BY created_at DESC (NULLS FIRST).
-- tedi_approval_requests, work_approval_decisions, work_interaction_responses:
--   the decision-label sweep reads max(sequence) of each ledger (~96k
--   rows/call) and walks sequence ranges, the Postgres form of the D1 rowid
--   cursor.
-- work_attempt_messages: Work wait reads one item's messages in sequence order.
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_domain_live_created" ON "memory_facts" ("organization_id","domain_id","created_at") WHERE (("archived_at" IS NULL) AND ("valid_to" IS NULL));--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_approval_requests_sequence" ON "tedi_approval_requests" ("sequence");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_approval_decisions_sequence" ON "work_approval_decisions" ("sequence");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_attempt_messages_item_sequence" ON "work_attempt_messages" ("org_id","work_item_id","sequence");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_interaction_responses_sequence" ON "work_interaction_responses" ("sequence");
