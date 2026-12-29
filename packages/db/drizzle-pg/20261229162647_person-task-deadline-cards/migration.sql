-- A task a person does is now announced in their Inbox when it is due. Close the
-- decision cards such tasks got before: an open one makes the task read as stuck.
UPDATE work_interactions i
SET status = 'cancelled',
	cancelled_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	resolution_fence = gen_random_uuid()::text,
	version = i.version + 1
FROM work_items w
WHERE i.status = 'open'
	AND i.creator_type = 'system'
	AND i.metadata->>'source' = 'deadline-decisions'
	AND w.org_id = i.org_id
	AND w.id = i.work_item_id
	AND w.executor_type = 'human'
	AND w.metadata->'deadlineDecision' IS NULL;
