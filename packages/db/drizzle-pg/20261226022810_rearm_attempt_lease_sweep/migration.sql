-- The move to Postgres on 27 November 2026 restored a few attempt rows to
-- their earlier running state after the sweep had expired them and removed
-- their timers. The sweep reads only claimed timers, so it never saw them
-- again. Give every active attempt without a timer one; the sweep then closes
-- the attempts whose lease has ended.
INSERT INTO work_due (org_id, kind, object_id, due_at)
SELECT org_id, 'work-attempt-lease-sweep', id, expires_at
FROM work_attempts
WHERE runtime_state IN ('queued', 'running', 'waiting', 'retrying')
	AND expires_at IS NOT NULL
ON CONFLICT (org_id, kind, object_id) DO NOTHING;
