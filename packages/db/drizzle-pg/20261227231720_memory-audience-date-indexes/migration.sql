-- Date search read the newest 512 live facts of a period and only then dropped
-- those the asker may not see; for one week that was all of them, so team
-- memories were never found (Work 8d62760f). These indexes seek one audience.
-- Their expression and condition must stay identical to recallAudience() and
-- liveColumns() in queries/memory-graph/recall-query.ts.
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_audience_time" ON "memory_facts" ("organization_id",(CASE WHEN "visibility" IN ('org','shared') THEN '' WHEN "visibility" = 'private' THEN "tedi_id" END),(coalesce("valid_from", "created_at") COLLATE "C")) WHERE "archived_at" IS NULL AND coalesce("review_status", '') NOT IN ('restricted','rejected','superseded','stale','disputed');--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_memory_facts_org_audience_until" ON "memory_facts" ("organization_id",(CASE WHEN "visibility" IN ('org','shared') THEN '' WHEN "visibility" = 'private' THEN "tedi_id" END),("valid_to" COLLATE "C")) WHERE "archived_at" IS NULL AND "valid_to" IS NOT NULL AND coalesce("review_status", '') NOT IN ('restricted','rejected','superseded','stale','disputed');
