-- Memory search reads a bounded number of index rows per word. Most facts are
-- archived, stale or graph-only, so the full index spent that bound on rows no
-- search may return: 512 rows for "postgres" held 15 usable facts (Work
-- 1da719ec). This index holds only facts a search may return; its condition
-- must stay identical to recallableColumns() in queries/memory-graph/recall-query.ts.
CREATE INDEX CONCURRENTLY "idx_memory_facts_recallable_vector_gin" ON "public"."memory_facts" USING gin ("recall_vector") WHERE "archived_at" IS NULL AND coalesce("review_status", '') NOT IN ('restricted','rejected','superseded','stale','disputed') AND coalesce("memory_scope", '') != 'graph' AND coalesce("use_policy", '') != 'do_not_inject_automatically';
