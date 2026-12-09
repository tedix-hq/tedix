-- Completed Work for the EU archive lake. The standby reader gets SELECT on
-- this view only, never on public.work_events (docs/engineering/archive-lake.md).
CREATE SCHEMA archive_lake
    CREATE VIEW work_completions AS
        SELECT org_id, work_item_id, occurred_at
        FROM public.work_events
        WHERE event_type = 'work.completed';
