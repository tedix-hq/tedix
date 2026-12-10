-- The owner may answer a request addressed to their designated lead agent
-- (organization metadata delegatedApprovals.leadAgents[ownerUserId]), since
-- routing sends the owner's agent questions to that lead. The response is
-- recorded in the owner's own name. Trigger-only; no table changes.
-- Rollback: restore the guard from 20261010144722; no rows are rewritten.
DROP TRIGGER `work_interaction_response_insert_guard`;
--> statement-breakpoint
CREATE TRIGGER `work_interaction_response_insert_guard` BEFORE INSERT ON `work_interaction_responses`
BEGIN
	SELECT RAISE(ABORT,'invalid interaction response state') WHERE NEW.`responder_type` NOT IN ('user','tedi','external_agent') OR NEW.`response_kind` NOT IN ('answer','input_provided','handoff_accepted','handoff_declined','coordination_update') OR NEW.`resolves_request` NOT IN (0,1) OR length(NEW.`resolution_fence`)=0;
	SELECT RAISE(ABORT,'interaction response lost resolution race') WHERE EXISTS(SELECT 1 FROM `work_interaction_responses` prior WHERE prior.`interaction_id`=NEW.`interaction_id` AND prior.`resolved_request_version`=NEW.`resolved_request_version`);
	SELECT RAISE(ABORT,'interaction response is stale or unauthorized') WHERE NOT EXISTS(
		SELECT 1 FROM `work_interactions` request WHERE request.`org_id`=NEW.`org_id` AND request.`id`=NEW.`interaction_id` AND request.`version`+1=NEW.`resolved_request_version` AND (
			(request.`status`='open' AND (request.`expires_at` IS NULL OR request.`expires_at`>NEW.`responded_at`) AND (request.`target_type` IS NULL OR (request.`target_type`=NEW.`responder_type` AND request.`target_id`=NEW.`responder_id`)))
			OR
			(request.`status`='open' AND (request.`expires_at` IS NULL OR request.`expires_at`>NEW.`responded_at`) AND request.`kind`='question' AND request.`target_type`='user' AND NEW.`responder_type`='tedi' AND NEW.`resolves_request`=1 AND json_extract(NEW.`metadata`,'$.draftOutcome')='auto' AND EXISTS(
				SELECT 1 FROM `work_interaction_reply_drafts` d WHERE d.`org_id`=NEW.`org_id` AND d.`interaction_id`=NEW.`interaction_id` AND d.`id`=json_extract(NEW.`metadata`,'$.draftId') AND d.`drafter_type`='tedi' AND d.`drafter_id`=NEW.`responder_id` AND d.`delivery`='auto'
			))
			OR
			(request.`status`='resolved' AND request.`kind`='question' AND request.`target_type`='user' AND NEW.`responder_type`='user' AND request.`target_id`=NEW.`responder_id` AND NEW.`resolves_request`=0 AND EXISTS(
				SELECT 1 FROM `work_interaction_responses` auto WHERE auto.`org_id`=request.`org_id` AND auto.`interaction_id`=request.`id` AND auto.`resolves_request`=1 AND auto.`responder_type`='tedi' AND json_extract(auto.`metadata`,'$.draftOutcome')='auto' AND auto.`id`=json_extract(NEW.`metadata`,'$.corrects')
			))
			OR
			(request.`status`='open' AND (request.`expires_at` IS NULL OR request.`expires_at`>NEW.`responded_at`) AND request.`target_type`='external_agent' AND NEW.`responder_type`='user' AND EXISTS(
				SELECT 1 FROM `organizations` o JOIN json_each(o.`metadata`,'$.delegatedApprovals.leadAgents') lead JOIN `external_agent_principals` a ON a.`organization_id`=o.`id` AND a.`id`=lead.value AND a.`status`='active' WHERE o.`id`=request.`org_id` AND lead.key=NEW.`responder_id` AND lead.value=request.`target_id`
			))
		)
	);
	SELECT RAISE(ABORT,'interaction response kind does not match request') WHERE NOT EXISTS(
		SELECT 1 FROM `work_interactions` request WHERE request.`org_id`=NEW.`org_id` AND request.`id`=NEW.`interaction_id` AND (
			(request.`kind`='question' AND NEW.`response_kind`='answer') OR (request.`kind`='input' AND NEW.`response_kind`='input_provided') OR
			(request.`kind`='handoff' AND NEW.`response_kind` IN ('handoff_accepted','handoff_declined')) OR (request.`kind`='coordination' AND NEW.`response_kind`='coordination_update')
		)
	);
	SELECT RAISE(ABORT,'invalid response actor') WHERE NOT (
		(NEW.`responder_type`='user' AND EXISTS(SELECT 1 FROM `organization_members` m WHERE m.`organization_id`=NEW.`org_id` AND m.`user_id`=NEW.`responder_id` AND m.`status`='active')) OR
		(NEW.`responder_type`='tedi' AND EXISTS(SELECT 1 FROM `tedis` t WHERE t.`organization_id`=NEW.`org_id` AND t.`id`=NEW.`responder_id` AND t.`retired_at` IS NULL)) OR
		(NEW.`responder_type`='external_agent' AND EXISTS(SELECT 1 FROM `external_agent_sessions` s JOIN `external_agent_principals` p ON p.`organization_id`=s.`organization_id` AND p.`id`=s.`principal_id` WHERE s.`organization_id`=NEW.`org_id` AND s.`principal_id`=NEW.`responder_id` AND s.`id`=NEW.`responder_session_id` AND s.`external_session_key`=NEW.`responder_external_session_key` AND s.`status`='active' AND p.`status`='active'))
	);
END;
