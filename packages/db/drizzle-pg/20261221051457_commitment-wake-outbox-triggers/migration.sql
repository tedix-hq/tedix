-- Keep the D1 writer wake IDs and timing. The catch-up scan still covers
-- changes written before these triggers were installed.
CREATE FUNCTION commitment_wake_outbox_shift_at(source_at text, delay interval)
RETURNS text LANGUAGE sql STABLE STRICT SET TimeZone TO 'UTC' AS $$
	SELECT CASE WHEN pg_input_is_valid(source_at, 'timestamp with time zone')
		THEN to_char((source_at::timestamptz + delay) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
	END;
$$;
--> statement-breakpoint
CREATE FUNCTION commitment_wake_outbox_enqueue(source_kind text, source_id text, source_org text, source_at text)
RETURNS void LANGUAGE sql STRICT AS $$
	INSERT INTO commitment_wake_outbox (id, kind, org_id, source_kind, source_id, due_at, next_send_at)
	SELECT $1 || ':' || $2 || ':' || $4, 'commitment_wake', $3, $1, $2, $4, wake.next_send_at
	FROM (SELECT commitment_wake_outbox_shift_at($4, interval '30 seconds') AS next_send_at) wake
	WHERE wake.next_send_at IS NOT NULL
	ON CONFLICT (id) DO NOTHING;
$$;
--> statement-breakpoint
CREATE FUNCTION commitment_wake_outbox_work_item_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM commitment_wake_outbox_enqueue('work_item', NEW.id, NEW.org_id, coalesce(NEW.deadline, NEW.due_date));
	IF NEW.disposition = 'accepted' AND NEW.accountable_owner_type = 'user' THEN
		PERFORM commitment_wake_outbox_enqueue('work_item', NEW.id, NEW.org_id,
			commitment_wake_outbox_shift_at(coalesce(NEW.updated_at, NEW.accepted_at, NEW.created_at), interval '2 days'));
	END IF;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION commitment_wake_outbox_work_event_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM commitment_wake_outbox_enqueue('work_event', NEW.id, NEW.org_id, NEW.occurred_at);
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION commitment_wake_outbox_memory_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM commitment_wake_outbox_enqueue('memory', NEW.id, NEW.organization_id, NEW.metadata ->> 'dueAt');
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION commitment_wake_outbox_tedi_approval_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM commitment_wake_outbox_enqueue('tedi_approval', NEW.id, NEW.org_id, NEW.resolved_at);
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER commitment_wake_outbox_work_item AFTER INSERT OR UPDATE ON work_items
FOR EACH ROW WHEN (
	NEW.disposition NOT IN ('completed', 'cancelled')
	AND (coalesce(NEW.deadline, NEW.due_date) IS NOT NULL
		OR (NEW.disposition = 'accepted' AND NEW.accountable_owner_type = 'user'))
)
EXECUTE FUNCTION commitment_wake_outbox_work_item_fn();
--> statement-breakpoint
CREATE TRIGGER commitment_wake_outbox_work_event AFTER INSERT ON work_events
FOR EACH ROW WHEN (
	NEW.event_type IN ('work.accepted', 'work.specification_updated', 'attempt.expired', 'lane.stale')
	OR (NEW.event_type = 'attempt.settled' AND (
		NEW.payload ->> 'outcome' = 'failed'
		OR (NEW.actor_type = 'external_agent' AND NEW.payload ->> 'outcome' = 'succeeded')
	))
)
EXECUTE FUNCTION commitment_wake_outbox_work_event_fn();
--> statement-breakpoint
CREATE TRIGGER commitment_wake_outbox_memory AFTER INSERT OR UPDATE ON memory_facts
FOR EACH ROW WHEN (
	NEW.fact_type = 'commitment'
	AND NEW.archived_at IS NULL AND NEW.valid_to IS NULL
	AND NEW.review_status NOT IN ('rejected', 'superseded', 'disputed')
	AND NEW.metadata ->> 'dueAt' IS NOT NULL
)
EXECUTE FUNCTION commitment_wake_outbox_memory_fn();
--> statement-breakpoint
CREATE TRIGGER commitment_wake_outbox_tedi_approval AFTER INSERT OR UPDATE ON tedi_approval_requests
FOR EACH ROW WHEN (
	NEW.status IN ('approved', 'rejected') AND NEW.workflow_id IS NULL
	AND NEW.resolved_by IS DISTINCT FROM 'policy' AND NEW.resolved_at IS NOT NULL
)
EXECUTE FUNCTION commitment_wake_outbox_tedi_approval_fn();
