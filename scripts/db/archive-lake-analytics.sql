-- Run in DuckDB from the root of a private mirror of the EU lake.
-- Archive and logs-database copies of one row both land in the lake; the
-- DISTINCT and count(DISTINCT) below collapse identical copies.
SET TimeZone = 'UTC';

CREATE TEMP VIEW lake_cost_rows AS
SELECT DISTINCT
    gateway_log_id, org_id, tedi_id, model, snapshot_at, estimated_cost_usd
FROM read_parquet('lake/v1/tedi_call_costs/day=*/*.parquet', hive_partitioning = true)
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
    FROM read_parquet('lake/v1/work_events/day=*/*.parquet', hive_partitioning = true)
    WHERE event_type = 'work.completed'
    UNION ALL
    SELECT org_id, work_item_id, occurred_at
    FROM read_parquet('lake/v1/work-completions/postgres.parquet')
)
SELECT org_id,
    date_trunc('week', occurred_at::TIMESTAMPTZ)::DATE AS week_start,
    count(DISTINCT work_item_id) AS completed_work_items
FROM completions
GROUP BY org_id, week_start
ORDER BY week_start, org_id;
