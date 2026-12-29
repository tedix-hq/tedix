-- The quarter-hourly job and the Schedules list read only tasks that repeat.
CREATE INDEX CONCURRENTLY "idx_work_items_repeating" ON "work_items" ("org_id","disposition","completed_at") WHERE jsonb_typeof("metadata" -> 'repeats') = 'object';
