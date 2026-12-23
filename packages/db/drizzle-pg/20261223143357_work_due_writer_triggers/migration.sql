BEGIN;
LOCK TABLE work_items, work_attempts, work_events, tedi_approval_requests, work_due
	IN SHARE ROW EXCLUSIVE MODE;

-- The initial repair and each subsequent writer use the same eligibility rules.
CREATE VIEW work_due_writer_timers (org_id, kind, object_id, due_at) AS
SELECT a.org_id, 'lane-stale', a.id,
	to_char(to_timestamp((extract(epoch FROM a.heartbeat_at::timestamptz)
		+ extract(epoch FROM a.expires_at::timestamptz)) / 2) AT TIME ZONE 'UTC',
		'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM work_attempts a
WHERE a.executor_type = 'external_agent' AND a.metadata->'lane' IN ('true'::jsonb, '1'::jsonb)
	AND a.outcome IS NULL AND a.runtime_state IN ('queued','running','waiting','retrying')
	AND pg_input_is_valid(a.heartbeat_at, 'timestamptz') AND pg_input_is_valid(a.expires_at, 'timestamptz')
UNION ALL
SELECT w.org_id, 'stale-delegation', w.id,
	to_char((greatest(coalesce(w.updated_at,w.created_at)::timestamptz, latest.finished_at::timestamptz)
		AT TIME ZONE 'UTC') + interval '7 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM work_items w
CROSS JOIN LATERAL (
	SELECT runtime_state, finished_at FROM work_attempts
	WHERE org_id = w.org_id AND work_item_id = w.id ORDER BY attempt_number DESC LIMIT 1
) latest
WHERE w.disposition = 'accepted' AND w.provenance->>'source' = 'kernelRuntime.directDelegation'
	AND latest.runtime_state = 'failed' AND pg_input_is_valid(latest.finished_at, 'timestamptz')
	AND pg_input_is_valid(coalesce(w.updated_at,w.created_at), 'timestamptz')
	AND NOT EXISTS (SELECT FROM work_attempts a WHERE a.org_id = w.org_id AND a.work_item_id = w.id
		AND a.runtime_state IN ('queued','running','waiting','retrying'))
UNION ALL
SELECT w.org_id, 'uncontracted-child', w.id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM work_items w
WHERE w.disposition IN ('accepted','proposed') AND w.delegation_root_id IS NOT NULL
	AND NOT EXISTS (SELECT FROM work_attempts a WHERE a.org_id = w.org_id AND a.work_item_id = w.id
		AND a.runtime_state IN ('queued','running','waiting','retrying'))
	AND NOT EXISTS (SELECT FROM work_events e WHERE e.org_id = w.org_id AND e.work_item_id = w.id
		AND e.id = w.id AND jsonb_typeof(e.payload->'taskContract') = 'object')
UNION ALL
SELECT w.org_id, 'repository-observer', w.id,
	CASE WHEN w.metadata #>> '{event,kind}' = 'push'
		THEN to_char((w.created_at::timestamptz AT TIME ZONE 'UTC') + interval '24 hours', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
		ELSE greatest(w.deadline,w.metadata->>'observerRetryAt') END
FROM work_items w
WHERE w.disposition IN ('accepted','proposed') AND w.metadata->'repositoryObserver' IN ('true'::jsonb, '1'::jsonb)
	AND ((w.metadata #>> '{event,kind}' = 'push' AND pg_input_is_valid(w.created_at,'timestamptz'))
		OR (w.metadata #>> '{event,kind}' = 'ship_red' AND w.deadline IS NOT NULL
			AND w.metadata->>'observerEscalatedAt' IS NULL
			AND coalesce(w.metadata #>> '{latestReport,stillRed}',w.metadata #>> '{report,stillRed}','1') IN ('true','1')))
UNION ALL
SELECT org_id, 'approval-expiry', id, expires_at FROM tedi_approval_requests
WHERE status = 'pending' AND expires_at IS NOT NULL;

CREATE FUNCTION refresh_work_due_writer_timers() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope_org text; scope_id text;
BEGIN
	IF TG_OP = 'DELETE' THEN
		scope_org := OLD.org_id;
		IF TG_ARGV[0] = 'work_item_id' THEN scope_id := OLD.work_item_id; ELSE scope_id := OLD.id; END IF;
	ELSE
		scope_org := NEW.org_id;
		IF TG_ARGV[0] = 'work_item_id' THEN scope_id := NEW.work_item_id; ELSE scope_id := NEW.id; END IF;
	END IF;
	-- An Attempt and a Work edit can change the same item's eligibility.
	-- Serialize their refreshes on the item before reading either source.
	IF TG_ARGV[0] = 'work_item_id' THEN
		PERFORM FROM work_items WHERE org_id = scope_org AND id = scope_id FOR NO KEY UPDATE;
	END IF;
	DELETE FROM work_due WHERE org_id = scope_org AND object_id = scope_id AND kind = ANY(TG_ARGV[1:]);
	INSERT INTO work_due (org_id, kind, object_id, due_at)
	SELECT org_id, kind, object_id, due_at FROM work_due_writer_timers
	WHERE org_id = scope_org AND object_id = scope_id AND kind = ANY(TG_ARGV[1:]);
	RETURN NULL;
END;
$$;

DROP TRIGGER work_due_lane_stale ON work_attempts;
DROP FUNCTION work_due_lane_stale_fn();
DROP TRIGGER work_due_maintenance_attempt ON work_attempts;
DROP FUNCTION work_due_maintenance_attempt_fn();
CREATE TRIGGER work_due_lane_stale AFTER INSERT OR UPDATE OR DELETE ON work_attempts
	FOR EACH ROW EXECUTE FUNCTION refresh_work_due_writer_timers('id','lane-stale');
CREATE TRIGGER work_due_maintenance_attempt AFTER INSERT OR UPDATE OR DELETE ON work_attempts
	FOR EACH ROW EXECUTE FUNCTION refresh_work_due_writer_timers('work_item_id','stale-delegation','uncontracted-child');
CREATE TRIGGER work_due_maintenance_item AFTER INSERT OR UPDATE OR DELETE ON work_items
	FOR EACH ROW EXECUTE FUNCTION refresh_work_due_writer_timers('id','stale-delegation','uncontracted-child','repository-observer');
CREATE TRIGGER work_due_child_allocation AFTER INSERT ON work_events
	FOR EACH ROW WHEN (NEW.id = NEW.work_item_id AND jsonb_typeof(NEW.payload->'taskContract') = 'object')
	EXECUTE FUNCTION refresh_work_due_writer_timers('work_item_id','uncontracted-child');
CREATE TRIGGER work_due_approval_expiry AFTER INSERT OR UPDATE OR DELETE ON tedi_approval_requests
	FOR EACH ROW EXECUTE FUNCTION refresh_work_due_writer_timers('id','approval-expiry');

-- Keep leases for unchanged timers. A child without a contract is already due;
-- don't move its existing due time just because the migration ran.
MERGE INTO work_due d USING work_due_writer_timers t
	ON (d.org_id = t.org_id AND d.kind = t.kind AND d.object_id = t.object_id)
WHEN MATCHED AND d.kind <> 'uncontracted-child' AND d.due_at <> t.due_at
	THEN UPDATE SET due_at = t.due_at, lease_until = '', status = 'pending'
WHEN NOT MATCHED BY TARGET THEN INSERT (org_id,kind,object_id,due_at) VALUES (t.org_id,t.kind,t.object_id,t.due_at)
WHEN NOT MATCHED BY SOURCE AND d.kind IN ('lane-stale','stale-delegation','uncontracted-child','repository-observer','approval-expiry')
	THEN DELETE;
COMMIT;
