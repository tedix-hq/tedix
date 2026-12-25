BEGIN;
-- A tedi's command in its task's own checkout may wait for the computer owner.
-- The checkout belongs to one Attempt, so the card closes in the transaction
-- that ends the Attempt, whichever path ends it. Cards for other places stay.
CREATE FUNCTION close_checkout_command_cards(attempt_org text, attempt_id text, ended_at text) RETURNS void LANGUAGE sql AS $$
	WITH closed AS (
		UPDATE tedi_approval_requests SET status = 'cancelled', resolved_at = ended_at, resolved_by = 'tedix',
			resolution = 'Closed: the run that asked for this ended, so the command did not run.'
		WHERE org_id = attempt_org AND status = 'pending' AND action_type = 'machine.home_write'
			AND payload #>> '{call,input,workspace}' = 'lane-' || replace(attempt_id, '-', '')
		RETURNING id, org_id, action_type
	)
	INSERT INTO audit_delivery_outbox (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, "timestamp")
	SELECT gen_random_uuid()::text, org_id, 'tedix', 'service', 'approval.cancelled', 'approval_request', id,
		jsonb_build_object('reason', 'attempt_ended', 'attemptId', attempt_id, 'actionType', action_type), now()
	FROM closed;
$$;
CREATE FUNCTION close_checkout_command_cards_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM close_checkout_command_cards(NEW.org_id, NEW.id, NEW.finished_at);
	RETURN NULL;
END
$$;
CREATE TRIGGER close_checkout_command_cards AFTER UPDATE OF finished_at ON work_attempts
	FOR EACH ROW WHEN (OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL)
	EXECUTE FUNCTION close_checkout_command_cards_fn();

-- The share lock makes a card and the end of its Attempt take turns: either the
-- card is there when the Attempt ends, or it is stored closed.
CREATE FUNCTION close_late_checkout_command_card_fn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	attempt record;
BEGIN
	SELECT id, finished_at INTO attempt FROM work_attempts
	WHERE org_id = NEW.org_id AND id = regexp_replace(NEW.payload #>> '{call,input,workspace}',
		'^lane-(.{8})(.{4})(.{4})(.{4})(.{12})$', '\1-\2-\3-\4-\5')
	FOR SHARE;
	IF attempt.finished_at IS NOT NULL THEN
		NEW.status := 'cancelled';
		NEW.resolved_at := attempt.finished_at;
		NEW.resolved_by := 'tedix';
		NEW.resolution := 'Closed: the run that asked for this ended, so the command did not run.';
		INSERT INTO audit_delivery_outbox (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, "timestamp")
		VALUES (gen_random_uuid()::text, NEW.org_id, 'tedix', 'service', 'approval.cancelled', 'approval_request', NEW.id,
			jsonb_build_object('reason', 'attempt_ended', 'attemptId', attempt.id, 'actionType', NEW.action_type), now());
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER close_late_checkout_command_card BEFORE INSERT ON tedi_approval_requests
	FOR EACH ROW WHEN (NEW.status = 'pending' AND NEW.action_type = 'machine.home_write'
		AND NEW.payload #>> '{call,input,workspace}' ~ '^lane-[0-9a-f]{32}$')
	EXECUTE FUNCTION close_late_checkout_command_card_fn();

-- Once for cards still open after their Attempt ended.
SELECT close_checkout_command_cards(a.org_id, a.id, a.finished_at)
FROM work_attempts a
WHERE a.finished_at IS NOT NULL AND a.id IN (
	SELECT regexp_replace(c.payload #>> '{call,input,workspace}', '^lane-(.{8})(.{4})(.{4})(.{4})(.{12})$', '\1-\2-\3-\4-\5')
	FROM tedi_approval_requests c WHERE c.status = 'pending' AND c.action_type = 'machine.home_write'
);
COMMIT;
