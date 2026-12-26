-- A verdict, owner or label written while the backfill ran found no facts row
-- to update. Read again the runs of all Work that changed in the last two hours.
SELECT count(save_work_attempt_routing_facts(o))
FROM work_attempt_outcomes AS o
WHERE o.finished_at >= '2026-11-21T00:00:00.000Z'
 AND (o.org_id, o.work_item_id) IN (
  SELECT e.org_id, e.work_item_id FROM work_events AS e
  WHERE e.occurred_at >= to_char((now() - interval '2 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
