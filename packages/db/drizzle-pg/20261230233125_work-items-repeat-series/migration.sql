-- A task a tedi repeats lists its runs; only those tasks carry the series.
CREATE INDEX CONCURRENTLY "idx_work_items_repeat_series" ON "work_items" ("org_id",("metadata" ->> 'repeatSeries')) WHERE ("metadata" ->> 'repeatSeries') IS NOT NULL;
