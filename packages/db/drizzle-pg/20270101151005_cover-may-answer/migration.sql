-- While a person is away, the owner or admin they named may answer a request
-- addressed to them; the answer is saved in the cover's own name with
-- metadata.coveredFor. The application also refuses the asks that stay with the
-- person (queries/work-items/away-cover.ts). Function-only; rollback: restore
-- the body from 20261210042031_owner_answers_for_lead.
CREATE OR REPLACE FUNCTION work_interaction_response_insert_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
PERFORM 1 FROM work_interactions WHERE org_id=NEW.org_id AND id=NEW.interaction_id FOR UPDATE;
IF NEW.responder_type NOT IN ('user','tedi','external_agent') OR NEW.response_kind NOT IN ('answer','input_provided','handoff_accepted','handoff_declined','coordination_update') OR NEW.resolves_request NOT IN (false,true) OR length(NEW.resolution_fence)=0 THEN
 RAISE EXCEPTION 'invalid interaction response state' USING ERRCODE = '23514';
 END IF;
IF EXISTS(SELECT 1 FROM work_interaction_responses prior WHERE prior.interaction_id=NEW.interaction_id AND prior.resolved_request_version=NEW.resolved_request_version) THEN
 RAISE EXCEPTION 'interaction response lost resolution race' USING ERRCODE = '23514';
 END IF;
IF NOT EXISTS(
		SELECT 1 FROM work_interactions request WHERE request.org_id=NEW.org_id AND request.id=NEW.interaction_id AND request.version+1=NEW.resolved_request_version AND (
			(request.status='open' AND (request.expires_at IS NULL OR request.expires_at>NEW.responded_at) AND (request.target_type IS NULL OR (request.target_type=NEW.responder_type AND request.target_id=NEW.responder_id)))
			OR
			(request.status='open' AND (request.expires_at IS NULL OR request.expires_at>NEW.responded_at) AND request.kind='question' AND request.target_type='user' AND NEW.responder_type='tedi' AND NEW.resolves_request = true AND (NEW.metadata #>> '{draftOutcome}')='auto' AND EXISTS(
				SELECT 1 FROM work_interaction_reply_drafts d WHERE d.org_id=NEW.org_id AND d.interaction_id=NEW.interaction_id AND d.id=(NEW.metadata #>> '{draftId}') AND d.drafter_type='tedi' AND d.drafter_id=NEW.responder_id AND d.delivery='auto'
			))
			OR
			(request.status='resolved' AND request.kind='question' AND request.target_type='user' AND NEW.responder_type='user' AND request.target_id=NEW.responder_id AND NEW.resolves_request = false AND EXISTS(
				SELECT 1 FROM work_interaction_responses auto WHERE auto.org_id=request.org_id AND auto.interaction_id=request.id AND auto.resolves_request = true AND auto.responder_type='tedi' AND (auto.metadata #>> '{draftOutcome}')='auto' AND auto.id=(NEW.metadata #>> '{corrects}')
			))
			OR
			(request.status='open' AND (request.expires_at IS NULL OR request.expires_at>NEW.responded_at) AND request.target_type='external_agent' AND NEW.responder_type='user' AND EXISTS(
				SELECT 1 FROM organizations o JOIN jsonb_each_text(o.metadata #> '{delegatedApprovals,leadAgents}') lead ON true JOIN external_agent_principals a ON a.organization_id=o.id AND a.id=lead.value AND a.status='active' WHERE o.id=request.org_id AND lead.key=NEW.responder_id AND lead.value=request.target_id
			))
			OR
			(request.status='open' AND (request.expires_at IS NULL OR request.expires_at>NEW.responded_at) AND request.target_type='user' AND NEW.responder_type='user' AND (NEW.metadata #>> '{coveredFor,userId}')=request.target_id AND EXISTS(
				SELECT 1 FROM organization_members away JOIN organization_members cover ON cover.organization_id=away.organization_id AND cover.user_id=away.cover_user_id AND cover.status='active' AND cover.role IN ('owner','admin') WHERE away.organization_id=request.org_id AND away.user_id=request.target_id AND away.status='active' AND away.cover_user_id=NEW.responder_id AND away.away_from<=NEW.responded_at AND away.away_until>NEW.responded_at
			))
		)
	) THEN
 RAISE EXCEPTION 'interaction response is stale or unauthorized' USING ERRCODE = '23514';
 END IF;
IF NOT EXISTS(
		SELECT 1 FROM work_interactions request WHERE request.org_id=NEW.org_id AND request.id=NEW.interaction_id AND (
			(request.kind='question' AND NEW.response_kind='answer') OR (request.kind='input' AND NEW.response_kind='input_provided') OR
			(request.kind='handoff' AND NEW.response_kind IN ('handoff_accepted','handoff_declined')) OR (request.kind='coordination' AND NEW.response_kind='coordination_update')
		)
	) THEN
 RAISE EXCEPTION 'interaction response kind does not match request' USING ERRCODE = '23514';
 END IF;
IF NOT (
		(NEW.responder_type='user' AND EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id=NEW.org_id AND m.user_id=NEW.responder_id AND m.status='active')) OR
		(NEW.responder_type='tedi' AND EXISTS(SELECT 1 FROM tedis t WHERE t.organization_id=NEW.org_id AND t.id=NEW.responder_id AND t.retired_at IS NULL)) OR
		(NEW.responder_type='external_agent' AND EXISTS(SELECT 1 FROM external_agent_sessions s JOIN external_agent_principals p ON p.organization_id=s.organization_id AND p.id=s.principal_id WHERE s.organization_id=NEW.org_id AND s.principal_id=NEW.responder_id AND s.id=NEW.responder_session_id AND s.external_session_key=NEW.responder_external_session_key AND s.status='active' AND p.status='active'))
	) THEN
 RAISE EXCEPTION 'invalid response actor' USING ERRCODE = '23514';
 END IF;
RETURN NEW;
END;
$body$;
