-- Fill in the runs settled before the triggers of the previous migration. A
-- summary covers 30 days. Oldest first, so the rows of the most recent runs,
-- which can still change, are locked only at the end.
INSERT INTO work_attempt_routing_facts
SELECT facts.*
FROM (
 SELECT o FROM work_attempt_outcomes AS o
 WHERE o.finished_at >= '2026-11-21T00:00:00.000Z'
 ORDER BY o.finished_at
) AS settled
CROSS JOIN LATERAL build_work_attempt_routing_facts(settled.o) AS facts
ON CONFLICT (attempt_id) DO NOTHING;--> statement-breakpoint
-- Outcomes keep their observed task labels since 17 Dec 2026. Work out those
-- of earlier runs once, from the Attempt, as realizedTaskFeatures did.
UPDATE work_attempt_routing_facts AS f
SET area = CASE WHEN jsonb_typeof(run.changes -> 'area') = 'string' THEN run.changes ->> 'area' END,
 size = CASE WHEN run.files >= 10 THEN 'large' WHEN run.files >= 3 THEN 'medium' WHEN run.files > 0 THEN 'small' END,
 difficulty = CASE WHEN run.files > 0 THEN
  CASE WHEN run.areas > 1 OR (run.files >= 10 AND f.tokens_out >= 40000) THEN 'hard'
   WHEN f.tokens_out > 0 AND f.tokens_out < 8000 AND run.files < 3 THEN 'mechanical'
   WHEN f.tokens_out > 0 THEN 'general' END END
FROM (
 SELECT a.id, a.metadata -> 'runnerChanges' AS changes,
  CASE WHEN jsonb_typeof(a.metadata #> '{runnerChanges,filesChanged}') = 'number' THEN (a.metadata #>> '{runnerChanges,filesChanged}')::numeric END AS files,
  CASE WHEN jsonb_typeof(a.metadata #> '{runnerChanges,areaCount}') = 'number' THEN (a.metadata #>> '{runnerChanges,areaCount}')::numeric END AS areas
 FROM work_attempt_outcomes AS o
 JOIN work_attempts AS a ON a.id = o.attempt_id AND a.org_id = o.org_id AND a.work_item_id = o.work_item_id
 WHERE o.finished_at >= '2026-11-21T00:00:00.000Z'
  AND jsonb_typeof(o.metadata -> 'realizedTaskFeatures') IS DISTINCT FROM 'object'
  AND o.outcome IN ('succeeded', 'landed_unverified', 'failed', 'rejected')
  AND coalesce(a.metadata ->> 'failureSource', '') NOT IN ('runner', 'tedix')
  AND coalesce(a.metadata ->> 'failureClass', '') <> 'environment'
  AND a.metadata -> 'agentTurnStarted' IS DISTINCT FROM 'false'::jsonb
  AND a.metadata #> '{routing,capacityRefused}' IS DISTINCT FROM 'true'::jsonb
) AS run
WHERE f.attempt_id = run.id;
