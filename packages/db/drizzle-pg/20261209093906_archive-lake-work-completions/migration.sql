-- Completed Work for the EU archive lake. The standby reader gets SELECT on
-- this view only, never on public.work_events (docs/engineering/archive-lake.md).
-- The EU primary already has this view, created by hand with the reader's
-- grants (Work cd0dbfa3); leave an existing view, its owner and grants as is.
DO $$
BEGIN
	IF to_regclass('archive_lake.work_completions') IS NULL THEN
		CREATE SCHEMA IF NOT EXISTS archive_lake;
		CREATE VIEW archive_lake.work_completions WITH (security_barrier = true) AS
			SELECT org_id, work_item_id, occurred_at
			FROM public.work_events
			WHERE event_type = 'work.completed';
	END IF;
END
$$;
