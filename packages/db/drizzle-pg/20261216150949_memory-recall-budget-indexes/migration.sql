-- memoryGraph/search stopped at its database time budget about 22 times an
-- hour (16 Dec 2026). Each index builds CONCURRENTLY in its own chunk so writes
-- to these busy tables continue during the build.
-- memory_facts: temporal recall parsed every live fact's times with
--   pg_input_is_valid before filtering by the window. It now first compares
--   the ISO date text in byte order; these expressions must stay identical to
--   temporalRecall in packages/db/src/queries/memory-graph/hybrid-recall.ts.
-- memory_entity_resolutions: lexical recall reads a bounded run of each
--   matching entity's active mentions in mention order, instead of reading
--   every resolution of a common entity name.
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_recall_time" ON "memory_facts" ("organization_id",(coalesce("valid_from", "created_at") COLLATE "C")) WHERE "archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_recall_until" ON "memory_facts" ("organization_id",("valid_to" COLLATE "C")) WHERE "archived_at" IS NULL AND "valid_to" IS NOT NULL;--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_memory_entity_resolution_active_entity" ON "memory_entity_resolutions" ("organization_id","entity_id","mention_id") WHERE "status" = 'active' AND "valid_to" IS NULL;
