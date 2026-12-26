-- Copy the outcomes recorded before the trigger of the previous migration. It
-- already keeps new ones, so this needs no table lock and holds up no
-- settlement: a row the trigger wrote meanwhile is no longer null and is left
-- alone. Runs of the last 45 days cover a 30-day report; older ones are read
-- from their outcome.
UPDATE work_attempt_usage_facts AS f
SET outcome = work_attempt_outcome_facts(o.metadata, o.tool, o.model, o.tokens_in, o.tokens_out, o.estimated_cost_usd)
FROM work_attempt_outcomes AS o
WHERE o.attempt_id = f.attempt_id
 AND f.outcome IS NULL
 AND o.finished_at >= to_char((now() - interval '45 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
