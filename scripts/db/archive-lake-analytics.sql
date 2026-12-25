-- Report on a run after archive-lake-files.sql has checked its files, in the
-- same DuckDB session. Archive and logs-database copies of one row both land in
-- the lake; the DISTINCT and count(DISTINCT) below collapse identical copies.
SELECT CASE WHEN count(*) > 0
    THEN error('Run Parquet row count or range mismatch: ' || min(coalesce(key, filename))) END
FROM lake_files f FULL JOIN lake_partition_counts p
    ON f.key = p.filename AND f.day = p.day AND f.store = p.source_store
WHERE f.archiveRows IS DISTINCT FROM p.rows OR f.parquetRows IS DISTINCT FROM p.rows
   OR f.minRowid IS DISTINCT FROM p.first_rowid OR f.maxRowid IS DISTINCT FROM p.last_rowid;

SELECT CASE WHEN count(*) IS DISTINCT FROM (SELECT workCompletions.rows FROM lake_run)
    THEN error('Postgres Work snapshot row count mismatch') END
FROM read_parquet(getvariable('lake_postgres_file'));

SELECT table_name, f.day, store, sum(archiveRows) AS archive_rows, sum(p.rows) AS parquet_rows
FROM lake_files f JOIN lake_partition_counts p ON key = filename
GROUP BY table_name, f.day, store
ORDER BY table_name, f.day, store;

SET VARIABLE lake_cost_files = (SELECT list(key) FROM lake_files WHERE table_name = 'tedi_call_costs');
SET VARIABLE lake_work_files = (SELECT list(key) FROM lake_files WHERE table_name = 'work_events');

CREATE TEMP VIEW lake_cost_rows AS
SELECT DISTINCT
    gateway_log_id, org_id, tedi_id, model, snapshot_at, estimated_cost_usd
FROM read_parquet(getvariable('lake_cost_files'))
WHERE data_quality = 'ok' AND estimated_cost_usd IS NOT NULL;

CREATE TEMP VIEW lake_costs AS
SELECT org_id, tedi_id, model, snapshot_at::TIMESTAMPTZ AS called_at, estimated_cost_usd
FROM lake_cost_rows
QUALIFY CASE
    WHEN gateway_log_id IS NULL OR count(*) OVER (PARTITION BY gateway_log_id) > 1
        THEN error('Missing gateway log ID or conflicting archived cost for one call')
    ELSE true
END;

SELECT org_id, date_trunc('week', called_at)::DATE AS week_start,
    sum(estimated_cost_usd) AS cost_usd
FROM lake_costs
WHERE org_id IS NOT NULL
GROUP BY org_id, week_start
ORDER BY week_start, org_id;

SELECT org_id, tedi_id, model, sum(estimated_cost_usd) AS cost_usd
FROM lake_costs
WHERE tedi_id IS NOT NULL
GROUP BY org_id, tedi_id, model
ORDER BY org_id, tedi_id, model;

-- The same completion can be present in D1 history and in migrated Postgres.
WITH completions AS (
    SELECT archive_owner AS org_id, work_item_id, occurred_at
    FROM read_parquet(getvariable('lake_work_files'))
    WHERE event_type = 'work.completed'
    UNION ALL
    SELECT org_id, work_item_id, occurred_at
    FROM read_parquet(getvariable('lake_postgres_file'))
)
SELECT org_id,
    date_trunc('week', occurred_at::TIMESTAMPTZ)::DATE AS week_start,
    count(DISTINCT work_item_id) AS completed_work_items
FROM completions
GROUP BY org_id, week_start
ORDER BY week_start, org_id;
