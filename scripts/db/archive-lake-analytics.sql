-- Set lake_manifest to the relative path of the run manifest before running.
-- Set lake_parquet_root for remote Parquet reads, or run from a private mirror.
-- Archive and logs-database copies of one row both land in the lake; the
-- DISTINCT and count(DISTINCT) below collapse identical copies.
SET TimeZone = 'UTC';

-- Leave room for the runner, Bun, and allocations outside DuckDB's buffer manager.
-- Scans and aggregates don't depend on input order or cached remote file contents.
SET memory_limit = '2GiB';
SET max_temp_directory_size = '2GiB';
SET threads = 2;
SET preserve_insertion_order = false;
SET enable_external_file_cache = false;

CREATE TEMP TABLE lake_run AS
SELECT * FROM read_json(getvariable('lake_manifest'), columns = {
    tables: 'STRUCT("table" VARCHAR, sourceObjects BIGINT, rejectedRows BIGINT, files STRUCT(key VARCHAR, day DATE, store VARCHAR, parquetSha256 VARCHAR, archiveRows BIGINT, parquetRows BIGINT, minRowid BIGINT, maxRowid BIGINT)[])[]',
    exports: 'STRUCT(binding VARCHAR, "table" VARCHAR, stoppedBy VARCHAR)[]',
    workCompletions: 'STRUCT(key VARCHAR, rows BIGINT, parquetSha256 VARCHAR)'
});

CREATE TEMP TABLE lake_tables AS
SELECT entry."table" AS table_name, entry.sourceObjects AS source_objects, len(entry.files) AS files,
    coalesce(entry.rejectedRows, 0) AS rejected_rows
FROM lake_run, unnest(tables) AS t(entry);

CREATE TEMP TABLE lake_files AS
SELECT entry."table" AS table_name,
    coalesce(getvariable('lake_parquet_root')::VARCHAR, '') || file.key AS key,
    file.* EXCLUDE (key)
FROM lake_run, unnest(tables) AS t(entry), unnest(entry.files) AS f(file);

-- Source rows are represented in Parquet files or counted in the audit rejects.
SELECT CASE WHEN
    (SELECT count(*) FROM lake_run
     WHERE workCompletions.key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM unnest(exports) AS t(e) WHERE e.stoppedBy IS DISTINCT FROM 'done')
       AND (SELECT count(DISTINCT e."table") FROM unnest(exports) AS t(e)
            WHERE (e.binding = 'LOGS_DB' AND e."table" IN ('audit_events', 'tedi_call_costs', 'tedi_usage_events'))
               OR (e.binding = 'DB' AND e."table" = 'work_events')) = 4) <> 1
    OR (SELECT count(DISTINCT table_name) FROM lake_tables
        WHERE table_name IN ('audit_events', 'tedi_call_costs', 'tedi_usage_events', 'work_events')
          AND (source_objects = 0) = (files = 0 AND rejected_rows = 0)) <> 4
    OR (SELECT count(*) FROM lake_tables) <> (SELECT count(DISTINCT table_name) FROM lake_tables)
    OR (SELECT count(*) FROM lake_files) <> (SELECT count(DISTINCT key) FROM lake_files)
THEN error('Run manifest has incomplete coverage or repeated Parquet keys') END;

SET VARIABLE lake_partition_files = (SELECT list(key) FROM lake_files);
SET VARIABLE lake_postgres_file = (
    SELECT coalesce(getvariable('lake_parquet_root')::VARCHAR, '') || workCompletions.key
    FROM lake_run
);

WITH expected AS (
    SELECT key, parquetSha256 FROM lake_files
    UNION ALL
    SELECT getvariable('lake_postgres_file'), workCompletions.parquetSha256 FROM lake_run
), observed AS (
    SELECT filename, sha256(content) AS digest
    FROM read_blob(list_append(getvariable('lake_partition_files'), getvariable('lake_postgres_file')))
)
SELECT CASE WHEN count(*) > 0 THEN error('Run Parquet digest mismatch: ' || min(key)) END
FROM expected LEFT JOIN observed ON key = filename
WHERE filename IS NULL OR parquetSha256 IS DISTINCT FROM digest;

CREATE TEMP TABLE lake_partition_counts AS
SELECT filename, day, source_store, count(*) AS rows, min(__rowid) AS first_rowid, max(__rowid) AS last_rowid
FROM read_parquet(getvariable('lake_partition_files'), filename = true, hive_partitioning = true, union_by_name = true)
GROUP BY filename, day, source_store;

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
