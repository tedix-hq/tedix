BEGIN;
LOCK TABLE work_interactions IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION lead_question_owner(q work_interactions) RETURNS text
LANGUAGE sql STABLE AS $$
	SELECT CASE WHEN q.target_type = 'external_agent' AND q.kind IN ('question','input','handoff') THEN
		coalesce((SELECT q.metadata->>'leadQuestionOwner' FROM organizations o
			WHERE o.id = q.org_id AND o.metadata->'delegatedApprovals'->'leadAgents'->>(q.metadata->>'leadQuestionOwner') = q.target_id),
			(SELECT w.accountable_owner_id FROM work_items w JOIN organizations o ON o.id = w.org_id
			 WHERE w.org_id = q.org_id AND w.id = q.work_item_id AND w.accountable_owner_type = 'user'
			   AND o.metadata->'delegatedApprovals'->'leadAgents'->>w.accountable_owner_id = q.target_id
			   AND ((q.creator_type = 'system' AND q.source = 'work-run-block') OR
			        (q.metadata #>> '{blockerRouting,ownerId}' = q.target_id AND q.creator_id <> q.target_id))))
	END
$$;

INSERT INTO work_due(org_id,kind,object_id,due_at)
SELECT q.org_id,'unread-lead-question',q.id,
	to_char((q.created_at::timestamptz + interval '1 hour') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM work_interactions q WHERE q.status = 'open' AND q.kind = 'handoff' AND q.target_type = 'external_agent'
	AND pg_input_is_valid(q.created_at,'timestamptz')
	AND (q.expires_at IS NULL OR q.expires_at::timestamptz > now()) AND lead_question_owner(q) IS NOT NULL
	AND NOT EXISTS (SELECT FROM work_interaction_responses r WHERE r.org_id = q.org_id AND r.interaction_id = q.id
		AND r.responder_type = q.target_type AND r.responder_id = q.target_id)
ON CONFLICT DO NOTHING;
COMMIT;
