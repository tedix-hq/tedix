-- The old index had grown to about 400 bytes per fact, scattered on disk, so
-- counting facts from it took two seconds. The new one holds the same columns
-- and is built before the old one goes, so no read is ever without it.
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_type_live_rank" ON "memory_facts" ("organization_id","fact_type","archived_at","valid_to","confidence","last_accessed_at","created_at");--> statement-breakpoint
DROP INDEX CONCURRENTLY "idx_memory_facts_org_type_rank";
