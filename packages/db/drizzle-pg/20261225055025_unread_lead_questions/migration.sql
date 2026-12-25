BEGIN;
LOCK TABLE work_interactions IN SHARE ROW EXCLUSIVE MODE;

-- Older routing receipts identify the answerer but omit the original recipient.
-- Only reconstruct it when both the linked Work and the lead designation agree.
CREATE FUNCTION lead_question_owner(q work_interactions) RETURNS text
LANGUAGE sql STABLE AS $$
	SELECT CASE WHEN q.target_type = 'external_agent' AND q.kind IN ('question','input') THEN
		coalesce((SELECT q.metadata->>'leadQuestionOwner' FROM organizations o
			WHERE o.id = q.org_id AND o.metadata->'delegatedApprovals'->'leadAgents'->>(q.metadata->>'leadQuestionOwner') = q.target_id),
			(SELECT w.accountable_owner_id FROM work_items w JOIN organizations o ON o.id = w.org_id
			 WHERE w.org_id = q.org_id AND w.id = q.work_item_id AND w.accountable_owner_type = 'user'
			   AND o.metadata->'delegatedApprovals'->'leadAgents'->>w.accountable_owner_id = q.target_id
			   AND ((q.creator_type = 'system' AND q.source = 'work-run-block') OR
			        (q.metadata #>> '{blockerRouting,ownerId}' = q.target_id AND q.creator_id <> q.target_id))))
	END
$$;

-- Presence means the addressed agent has not read the request. The first
-- timely read retires the timer; retries and reads by others leave it alone.
CREATE FUNCTION schedule_unread_lead_question() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status = 'open' AND lead_question_owner(NEW) IS NOT NULL THEN
		INSERT INTO work_due(org_id,kind,object_id,due_at) VALUES (
			NEW.org_id,'unread-lead-question',NEW.id,
			to_char((NEW.created_at::timestamptz + interval '1 hour') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
	END IF;
	RETURN NULL;
END
$$;
CREATE TRIGGER schedule_unread_lead_question AFTER INSERT ON work_interactions
	FOR EACH ROW WHEN (NEW.target_type = 'external_agent') EXECUTE FUNCTION schedule_unread_lead_question();

INSERT INTO work_due(org_id,kind,object_id,due_at)
SELECT q.org_id,'unread-lead-question',q.id,
	to_char((q.created_at::timestamptz + interval '1 hour') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM work_interactions q WHERE q.status = 'open' AND q.target_type = 'external_agent'
	AND NOT q.metadata ? 'leadQuestionOwner'
	AND pg_input_is_valid(q.created_at,'timestamptz')
	AND (q.expires_at IS NULL OR q.expires_at::timestamptz > now()) AND lead_question_owner(q) IS NOT NULL
	AND NOT EXISTS (SELECT FROM work_interaction_responses r WHERE r.org_id = q.org_id AND r.interaction_id = q.id
		AND r.responder_type = q.target_type AND r.responder_id = q.target_id);

-- Permit only the timeout transition. Preserve the request ID, its Work wait,
-- the creator session, deadlines, history and every other immutable field.
CREATE FUNCTION is_unread_lead_return(before_row work_interactions, after_row work_interactions)
RETURNS boolean LANGUAGE sql STABLE AS $$
	SELECT before_row.status = 'open' AND before_row.target_type = 'external_agent'
		AND after_row.target_type = 'user' AND after_row.target_id = lead_question_owner(before_row)
		AND after_row.version = before_row.version + 1
		AND after_row.metadata = before_row.metadata || jsonb_build_object('returnedFromLead',before_row.target_id)
		AND (to_jsonb(after_row) - ARRAY['target_type','target_id','metadata','version']) =
		    (to_jsonb(before_row) - ARRAY['target_type','target_id','metadata','version'])
		AND before_row.created_at::timestamptz + interval '1 hour' <= now()
		AND (before_row.expires_at IS NULL OR before_row.expires_at::timestamptz > now())
		AND EXISTS (SELECT FROM work_due d WHERE d.org_id = before_row.org_id AND d.object_id = before_row.id
			AND d.kind = 'unread-lead-question' AND d.due_at::timestamptz <= now())
$$;
DROP TRIGGER work_interaction_delegation_guard ON work_interactions;
CREATE TRIGGER work_interaction_delegation_guard BEFORE UPDATE ON work_interactions
	FOR EACH ROW WHEN (OLD.target_type IS DISTINCT FROM 'external_agent' OR NEW.target_type IS DISTINCT FROM 'user'
		OR is_unread_lead_return(OLD,NEW) IS NOT TRUE)
	EXECUTE FUNCTION work_interaction_delegation_guard_fn();
COMMIT;
