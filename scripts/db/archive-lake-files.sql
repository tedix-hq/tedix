-- Check run manifest coverage, file digests and row counts in a local mirror.
-- Set lake_manifest to the relative path of the run manifest before running.
-- Set lake_batch to a list of manifest keys to check only those files. The
-- counts stay in lake_partition_counts, so a replay can check a lake larger than
-- its disk one batch at a time. archive-lake-analytics.sql then reads them.
SET TimeZone = 'UTC';

-- Leave room for the runner, Bun, and allocations outside DuckDB's buffer manager.
-- Scans and aggregates don't depend on input order or cached file contents.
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
SELECT entry."table" AS table_name, file.*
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

SET VARIABLE lake_postgres_file = (SELECT workCompletions.key FROM lake_run);

CREATE TEMP TABLE lake_batch_objects AS
SELECT key, parquetSha256, is_partition
FROM (
    SELECT key, parquetSha256, true AS is_partition FROM lake_files
    UNION ALL
    SELECT workCompletions.key, workCompletions.parquetSha256, false FROM lake_run
)
WHERE getvariable('lake_batch') IS NULL
   OR key IN (SELECT unnest(getvariable('lake_batch')::VARCHAR[]));

SET VARIABLE lake_batch_files = (SELECT list(key) FROM lake_batch_objects);
SET VARIABLE lake_batch_partitions = (SELECT list(key) FROM lake_batch_objects WHERE is_partition);

WITH observed AS (
    SELECT filename, sha256(content) AS digest
    FROM read_blob(getvariable('lake_batch_files'))
)
SELECT CASE WHEN count(*) > 0 THEN error('Run Parquet digest mismatch: ' || min(key)) END
FROM lake_batch_objects LEFT JOIN observed ON key = filename
WHERE filename IS NULL OR parquetSha256 IS DISTINCT FROM digest;

CREATE TABLE IF NOT EXISTS lake_partition_counts (
    filename VARCHAR, day DATE, source_store VARCHAR,
    rows BIGINT, first_rowid BIGINT, last_rowid BIGINT
);
INSERT INTO lake_partition_counts
SELECT filename, day, source_store, count(*), min(__rowid), max(__rowid)
FROM read_parquet(getvariable('lake_batch_partitions'), filename = true, hive_partitioning = true, union_by_name = true)
GROUP BY filename, day, source_store;
