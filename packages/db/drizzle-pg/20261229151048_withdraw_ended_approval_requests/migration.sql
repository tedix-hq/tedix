BEGIN;
-- What asked for an approval can end while the request still waits. The request
-- closes in the transaction that ends it, whichever path ends it, so nobody is
-- asked for something that is no longer needed and nobody can approve it later.
CREATE FUNCTION close_approval_requests(request_org text, request_ids text[], note text, detail jsonb) RETURNS void LANGUAGE sql AS $$
	WITH closed AS (
		UPDATE tedi_approval_requests SET status = 'cancelled', resolved_by = 'tedix', resolution = note,
			resolved_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
		WHERE org_id = request_org AND status = 'pending' AND id = ANY(request_ids)
		RETURNING id, org_id, action_type
	)
	INSERT INTO audit_delivery_outbox (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, "timestamp")
	SELECT gen_random_uuid()::text, org_id, 'tedix', 'service', 'approval.cancelled', 'approval_request', id,
		detail || jsonb_build_object('actionType', action_type), now()
	FROM closed;
$$;

-- A finished task. A run that ends while its task stays open keeps the task's
-- requests: the task waits for them and its next run uses the answer.
CREATE FUNCTION close_ended_task_approvals_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM close_approval_requests(NEW.org_id, ARRAY(
		SELECT id FROM tedi_approval_requests
		WHERE org_id = NEW.org_id AND status = 'pending' AND work_item_id = NEW.id
	), 'Withdrawn: the task that asked for this has ended.',
		jsonb_build_object('reason', 'task_ended', 'workItemId', NEW.id));
	RETURN NULL;
END
$$;
CREATE TRIGGER close_ended_task_approvals AFTER UPDATE OF disposition ON work_items
	FOR EACH ROW WHEN (OLD.disposition IS DISTINCT FROM NEW.disposition AND NEW.disposition IN ('completed', 'cancelled'))
	EXECUTE FUNCTION close_ended_task_approvals_fn();

-- A call that names the run that asked for it cannot run once that run is over.
CREATE FUNCTION close_ended_attempt_approvals_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM close_approval_requests(NEW.org_id, ARRAY(
		SELECT id FROM tedi_approval_requests
		WHERE org_id = NEW.org_id AND status = 'pending' AND work_item_id = NEW.work_item_id
			AND payload ->> 'requestingAttemptId' = NEW.id AND payload #>> '{args,attemptId}' = NEW.id
	), 'Withdrawn: the run that asked for this has ended.',
		jsonb_build_object('reason', 'attempt_ended', 'attemptId', NEW.id));
	RETURN NULL;
END
$$;
CREATE TRIGGER close_ended_attempt_approvals AFTER UPDATE OF finished_at ON work_attempts
	FOR EACH ROW WHEN (OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL)
	EXECUTE FUNCTION close_ended_attempt_approvals_fn();

-- A chat run that was stopped or failed. A completed run may have asked on
-- purpose and handed the answer to the person, so its request stays.
CREATE FUNCTION close_ended_run_approvals_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM close_approval_requests(NEW.organization_id, ARRAY(
		SELECT id FROM tedi_approval_requests
		WHERE org_id = NEW.organization_id AND status = 'pending' AND payload ->> 'homeRunId' = NEW.id
	), 'Withdrawn: the run that asked for this has ended.',
		jsonb_build_object('reason', CASE NEW.status WHEN 'canceled' THEN 'parent_run_canceled' ELSE 'parent_run_failed' END, 'homeRunId', NEW.id));
	RETURN NULL;
END
$$;
CREATE TRIGGER close_ended_run_approvals AFTER UPDATE OF status ON kernel_runtime_runs
	FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('canceled', 'failed'))
	EXECUTE FUNCTION close_ended_run_approvals_fn();

-- An archived or deleted chat.
CREATE FUNCTION close_ended_chat_approvals_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM close_approval_requests(NEW.organization_id, ARRAY(
		SELECT id FROM tedi_approval_requests
		WHERE org_id = NEW.organization_id AND status = 'pending' AND NEW.conversation_id IN (
			payload ->> 'conversationId', payload ->> 'homeConversationId',
			payload #>> '{call,replyConversationId}', payload #>> '{call,commandChat}')
	), 'Withdrawn: the chat that asked for this was archived or deleted.',
		jsonb_build_object('reason', 'chat_ended', 'conversationId', NEW.conversation_id));
	RETURN NULL;
END
$$;
CREATE TRIGGER close_ended_chat_approvals AFTER UPDATE OF archived_at, deleted_at ON kernel_conversations
	FOR EACH ROW WHEN ((OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL) OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL))
	EXECUTE FUNCTION close_ended_chat_approvals_fn();

-- Once for requests whose task ended before this rule existed.
SELECT close_approval_requests(r.org_id, ARRAY[r.id], 'Withdrawn: the task that asked for this has ended.',
	jsonb_build_object('reason', 'task_ended', 'workItemId', r.work_item_id))
FROM tedi_approval_requests r
JOIN work_items w ON w.org_id = r.org_id AND w.id = r.work_item_id
WHERE r.status = 'pending' AND w.disposition IN ('completed', 'cancelled');
COMMIT;
