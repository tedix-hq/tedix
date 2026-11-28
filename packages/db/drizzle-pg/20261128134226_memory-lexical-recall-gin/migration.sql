-- Tenant-scoped memory recall ranked every organization fact with a fresh
-- to_tsvector plus a correlated entity-name subquery (21s CPU in 15 minutes on
-- PlanetScale Insights, 2026-11-28). The fact text vector is now index-backed
-- and entity names resolve entity-first, so only match candidates pay the
-- ranking cost. The query keeps the same combined vector for ts_rank.
CREATE INDEX "idx_memory_facts_recall_content_gin" ON "memory_facts" USING GIN (to_tsvector('simple', coalesce("summary", '') || E'\n' || "content"));
--> statement-breakpoint
CREATE INDEX "idx_memory_entities_recall_name_gin" ON "memory_entities" USING GIN (to_tsvector('simple', "display_name"));
