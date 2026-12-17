-- tedix: destructive-reviewed Work-Item: 964409bb-5cfd-4226-b68f-052f46569fd8
-- Keep the newest definition and carry forward usage and revision counters.
BEGIN;--> statement-breakpoint
LOCK TABLE tedi_muscle_memory IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
WITH ranked AS (
  SELECT id, row_number() OVER procedure AS position,
    count(*) OVER (PARTITION BY organization_id, tedi_id, name) AS copies,
    sum(usage_count) OVER procedure AS total_usage,
    sum(success_count) OVER procedure AS total_success,
    sum(failure_count) OVER procedure AS total_failure,
    max(last_used_at) OVER procedure AS last_use,
    max(version) OVER procedure AS latest_version
  FROM tedi_muscle_memory
  WINDOW procedure AS (
    PARTITION BY organization_id, tedi_id, name
    ORDER BY created_at DESC NULLS LAST, id DESC
    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
  )
)
UPDATE tedi_muscle_memory
SET usage_count = ranked.total_usage, success_count = ranked.total_success,
  failure_count = ranked.total_failure, last_used_at = ranked.last_use,
  version = ranked.latest_version
FROM ranked
WHERE tedi_muscle_memory.id = ranked.id AND ranked.position = 1 AND ranked.copies > 1;--> statement-breakpoint
DELETE FROM tedi_muscle_memory WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (
      PARTITION BY organization_id, tedi_id, name
      ORDER BY created_at DESC NULLS LAST, id DESC
    ) AS position
    FROM tedi_muscle_memory
  ) AS ranked WHERE position > 1
);--> statement-breakpoint
DROP INDEX "idx_muscle_memory_tedi_name";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_muscle_memory_tedi_name" ON "tedi_muscle_memory" ("tedi_id","name");--> statement-breakpoint
COMMIT;
