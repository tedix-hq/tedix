BEGIN;
-- Work that closes sends its open requests to the next maintenance tick, which
-- expires those that asked only on behalf of that Work.
CREATE FUNCTION schedule_closed_work_requests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO work_due(org_id,kind,object_id,due_at)
	SELECT NEW.org_id,'closed-work-requests',NEW.id,
		to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
	WHERE EXISTS (SELECT FROM work_interactions q WHERE q.org_id = NEW.org_id AND q.work_item_id = NEW.id
		AND q.status = 'open' AND q.kind IN ('question','input','handoff'))
	ON CONFLICT (org_id,kind,object_id) DO UPDATE SET due_at = EXCLUDED.due_at, lease_until = '';
	RETURN NULL;
END
$$;
CREATE TRIGGER schedule_closed_work_requests AFTER UPDATE OF disposition ON work_items
	FOR EACH ROW WHEN (NEW.disposition IN ('completed','cancelled') AND OLD.disposition NOT IN ('completed','cancelled'))
	EXECUTE FUNCTION schedule_closed_work_requests();

-- Once for requests already open on closed Work.
INSERT INTO work_due(org_id,kind,object_id,due_at)
SELECT DISTINCT w.org_id,'closed-work-requests',w.id,to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM work_interactions q JOIN work_items w ON w.org_id = q.org_id AND w.id = q.work_item_id
WHERE q.status = 'open' AND q.kind IN ('question','input','handoff') AND w.disposition IN ('completed','cancelled')
ON CONFLICT DO NOTHING;
COMMIT;
