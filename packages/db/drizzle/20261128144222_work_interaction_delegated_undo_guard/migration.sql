-- Allow stamping delegatedApprovalUndoneAt / delegatedApprovalUndoId once on a resolved delegated interaction.
-- Request identity, routing, lifecycle and all other metadata remain unchanged.
-- Rollback: restore the delegation guard from 20261126071520; no rows are rewritten.
DROP TRIGGER work_interaction_delegation_guard;
--> statement-breakpoint
CREATE TRIGGER `work_interaction_delegation_guard` BEFORE UPDATE ON `work_interactions`
WHEN (NEW.`target_type` IS NOT OLD.`target_type` OR NEW.`target_id` IS NOT OLD.`target_id` OR NEW.`metadata` IS NOT OLD.`metadata`
) AND NOT (NEW.`target_type` IS OLD.`target_type` AND NEW.`target_id` IS OLD.`target_id`
 AND NEW.`metadata` IS NOT OLD.`metadata`
 AND OLD.`target_type`='user' AND OLD.`creator_type` IN ('tedi','external_agent')
 AND json_remove(NEW.`metadata`,'$.notification','$.followThrough') IS json_remove(OLD.`metadata`,'$.notification','$.followThrough') OR (NEW.target_type IS OLD.target_type AND NEW.target_id IS OLD.target_id
 AND OLD.status='open' AND NEW.status='open' AND OLD.target_type='user'
 AND NEW.version=OLD.version+1
 AND json_remove(NEW.metadata,'$.cardContent','$.cardRevision','$.proposal') IS json_remove(OLD.metadata,'$.cardContent','$.cardRevision','$.proposal')
 AND json_extract(NEW.metadata,'$.cardRevision')=coalesce(json_extract(OLD.metadata,'$.cardRevision'),1)+1
 AND EXISTS (SELECT 1 FROM work_interaction_card_revisions r WHERE r.org_id=OLD.org_id AND r.request_id=OLD.id AND r.revision=json_extract(NEW.metadata,'$.cardRevision') AND r.body=json_extract(NEW.metadata,'$.cardContent') AND ((r.proposal IS NULL AND json_extract(NEW.metadata,'$.proposal') IS json_extract(OLD.metadata,'$.proposal')) OR (r.proposal IS NOT NULL AND json(r.proposal) IS json(json_extract(NEW.metadata,'$.proposal')))))) OR (NEW.target_type IS OLD.target_type AND NEW.target_id IS OLD.target_id
 AND OLD.creator_type='system' AND OLD.target_type='user' AND OLD.status='open' AND NEW.status='open' AND NEW.version=OLD.version
 AND json_remove(NEW.metadata,'$.followThrough') IS json_remove(OLD.metadata,'$.followThrough')
 AND EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=OLD.org_id AND r.interaction_id=OLD.id AND r.resolved_request_version=OLD.version AND json_extract(r.metadata,'$.cardAction')='ask_changes')))
 AND NOT (NEW.target_type IS OLD.target_type AND NEW.target_id IS OLD.target_id
 AND OLD.target_type='user' AND OLD.status IN ('open','cancelled') AND NEW.status IN ('open','cancelled')
 AND NEW.version=OLD.version+1
 AND json_remove(NEW.metadata,'$.cardContent','$.cardRevision','$.proposal','$.curation') IS json_remove(OLD.metadata,'$.cardContent','$.cardRevision','$.proposal','$.curation')
 AND json_extract(NEW.metadata,'$.cardRevision')=coalesce(json_extract(OLD.metadata,'$.cardRevision'),1)+1
 AND json_extract(NEW.metadata,'$.curation.schema')='tedix.deck-curation.v1'
 AND json_extract(NEW.metadata,'$.curation.status')=NEW.status
 AND EXISTS (SELECT 1 FROM work_interaction_card_revisions r WHERE r.org_id=OLD.org_id AND r.request_id=OLD.id
  AND r.revision=json_extract(NEW.metadata,'$.cardRevision') AND r.body=json_extract(NEW.metadata,'$.cardContent')
  AND json_valid(r.instruction) AND json(r.instruction)=json(json_extract(NEW.metadata,'$.curation'))
  AND ((r.cause='agent_rewrite' AND OLD.status='open') OR (r.cause='restore' AND json_extract(OLD.metadata,'$.curation.schema')='tedix.deck-curation.v1'))
  AND ((r.proposal IS NULL AND json_extract(NEW.metadata,'$.proposal') IS json_extract(OLD.metadata,'$.proposal')) OR (r.proposal IS NOT NULL AND json(r.proposal) IS json(json_extract(NEW.metadata,'$.proposal'))))))
 AND NOT (NEW.id IS OLD.id
 AND NEW.org_id IS OLD.org_id
 AND NEW.work_item_id IS OLD.work_item_id
 AND NEW.case_id IS OLD.case_id
 AND NEW.project_id IS OLD.project_id
 AND NEW.kind IS OLD.kind
 AND NEW.subject IS OLD.subject
 AND NEW.prompt IS OLD.prompt
 AND NEW.creator_type IS OLD.creator_type
 AND NEW.creator_id IS OLD.creator_id
 AND NEW.creator_session_id IS OLD.creator_session_id
 AND NEW.creator_external_session_key IS OLD.creator_external_session_key
 AND NEW.target_type IS OLD.target_type
 AND NEW.target_id IS OLD.target_id
 AND NEW.due_at IS OLD.due_at
 AND NEW.expires_at IS OLD.expires_at
 AND NEW.created_at IS OLD.created_at
 AND OLD.target_type='user' AND OLD.status='open' AND NEW.status='expired'
 AND NEW.version=OLD.version+1
 AND NEW.resolution_fence IS NOT NULL AND NEW.resolution_fence IS NOT OLD.resolution_fence
 AND NEW.resolved_at IS NULL AND NEW.cancelled_at IS NULL
 AND NEW.expired_at=json_extract(NEW.metadata,'$.supersession.at')
 AND julianday(NEW.expired_at)>=julianday(OLD.created_at)
 AND json_remove(NEW.metadata,'$.supersession') IS json_remove(OLD.metadata,'$.supersession')
 AND json_type(NEW.metadata,'$.supersession')='object'
 AND json_type(NEW.metadata,'$.supersession.at')='text'
 AND json_type(NEW.metadata,'$.supersession.supersededBy')='text'
 AND json_extract(NEW.metadata,'$.supersession.reason')='newer_support_draft'
 AND json_type(OLD.metadata,'$.supportTicketId')='text'
 AND json_type(OLD.metadata,'$.supportVersion')='integer'
 AND (json_extract(OLD.metadata,'$.source')='support-draft' OR (
  json_extract(OLD.metadata,'$.source')='night-source-adapter'
  AND json_extract(OLD.metadata,'$.originalSource')='support-work-draft'
  AND json_extract(OLD.metadata,'$.sourceKey')='support-draft:' || json_extract(OLD.metadata,'$.supportTicketId') || ':' || json_extract(OLD.metadata,'$.supportVersion')
  AND json_extract(OLD.metadata,'$.decisionDeck.classId')='support.reply'
  AND json_extract(OLD.metadata,'$.decisionDeck.kind')='outbound'))
 AND EXISTS (SELECT 1 FROM work_interactions newer WHERE
  newer.id=json_extract(NEW.metadata,'$.supersession.supersededBy')
  AND newer.org_id=OLD.org_id AND newer.target_type=OLD.target_type AND newer.target_id=OLD.target_id
  AND json_extract(newer.metadata,'$.source')='support-draft'
  AND json_extract(newer.metadata,'$.supportTicketId')=json_extract(OLD.metadata,'$.supportTicketId')
  AND json_type(newer.metadata,'$.supportVersion')='integer'
  AND json_extract(newer.metadata,'$.supportVersion')>json_extract(OLD.metadata,'$.supportVersion')))
 AND NOT (NEW.id IS OLD.id
 AND NEW.org_id IS OLD.org_id
 AND NEW.work_item_id IS OLD.work_item_id
 AND NEW.case_id IS OLD.case_id
 AND NEW.project_id IS OLD.project_id
 AND NEW.kind IS OLD.kind
 AND NEW.status IS OLD.status
 AND NEW.subject IS OLD.subject
 AND NEW.prompt IS OLD.prompt
 AND NEW.creator_type IS OLD.creator_type
 AND NEW.creator_id IS OLD.creator_id
 AND NEW.creator_session_id IS OLD.creator_session_id
 AND NEW.creator_external_session_key IS OLD.creator_external_session_key
 AND NEW.target_type IS OLD.target_type
 AND NEW.target_id IS OLD.target_id
 AND NEW.due_at IS OLD.due_at
 AND NEW.expires_at IS OLD.expires_at
 AND NEW.resolution_fence IS OLD.resolution_fence
 AND NEW.created_at IS OLD.created_at
 AND NEW.resolved_at IS OLD.resolved_at
 AND NEW.cancelled_at IS OLD.cancelled_at
 AND NEW.expired_at IS OLD.expired_at
 AND NEW.version IS OLD.version
 AND OLD.target_type='user' AND OLD.status='open'
 AND json_remove(NEW.metadata,'$.followThrough') IS json_remove(OLD.metadata,'$.followThrough')
 AND json_remove(coalesce(json_extract(NEW.metadata,'$.followThrough'),'{}'),'$.snoozedUntil') IS json_remove(coalesce(json_extract(OLD.metadata,'$.followThrough'),'{}'),'$.snoozedUntil')
 AND json_type(NEW.metadata,'$.followThrough.snoozedUntil')='text'
 AND julianday(json_extract(NEW.metadata,'$.followThrough.snoozedUntil')) IS NOT NULL)
 AND NOT (NEW.`id` IS OLD.`id`
 AND NEW.`org_id` IS OLD.`org_id`
 AND NEW.`work_item_id` IS OLD.`work_item_id`
 AND NEW.`case_id` IS OLD.`case_id`
 AND NEW.`project_id` IS OLD.`project_id`
 AND NEW.`kind` IS OLD.`kind`
 AND NEW.`subject` IS OLD.`subject`
 AND NEW.`prompt` IS OLD.`prompt`
 AND NEW.`creator_type` IS OLD.`creator_type`
 AND NEW.`creator_id` IS OLD.`creator_id`
 AND NEW.`creator_session_id` IS OLD.`creator_session_id`
 AND NEW.`creator_external_session_key` IS OLD.`creator_external_session_key`
 AND NEW.`status` IS OLD.`status`
 AND NEW.`due_at` IS OLD.`due_at`
 AND NEW.`expires_at` IS OLD.`expires_at`
 AND NEW.`resolution_fence` IS OLD.`resolution_fence`
 AND NEW.`created_at` IS OLD.`created_at`
 AND NEW.`resolved_at` IS OLD.`resolved_at`
 AND NEW.`cancelled_at` IS OLD.`cancelled_at`
 AND NEW.`expired_at` IS OLD.`expired_at`
 AND OLD.kind='coordination' AND OLD.target_type='tedi' AND NEW.target_type='user'
 AND OLD.status='open' AND NEW.version=OLD.version+1
 AND json_type(OLD.metadata,'$.ownershipRoute') IS NULL
 AND json_remove(NEW.metadata,'$.ownershipRoute') IS json(OLD.metadata)
 AND json_extract(NEW.metadata,'$.ownershipRoute.fromTediId') IS OLD.target_id
 AND json_extract(NEW.metadata,'$.ownershipRoute.recipientId') IS NEW.target_id
 AND EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=OLD.org_id AND w.id=OLD.work_item_id AND w.disposition='proposed'
  AND w.accountable_owner_id IS NULL AND w.steward_type='tedi' AND w.steward_id=OLD.target_id)
 AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=OLD.org_id AND m.user_id=NEW.target_id
  AND m.kind='human' AND m.status='active' AND m.role IN ('owner','admin')))
 AND NOT (NEW.`id` IS OLD.`id`
 AND NEW.`org_id` IS OLD.`org_id`
 AND NEW.`work_item_id` IS OLD.`work_item_id`
 AND NEW.`case_id` IS OLD.`case_id`
 AND NEW.`project_id` IS OLD.`project_id`
 AND NEW.`kind` IS OLD.`kind`
 AND NEW.`subject` IS OLD.`subject`
 AND NEW.`prompt` IS OLD.`prompt`
 AND NEW.`creator_type` IS OLD.`creator_type`
 AND NEW.`creator_id` IS OLD.`creator_id`
 AND NEW.`creator_session_id` IS OLD.`creator_session_id`
 AND NEW.`creator_external_session_key` IS OLD.`creator_external_session_key`
 AND NEW.`status` IS OLD.`status`
 AND NEW.`due_at` IS OLD.`due_at`
 AND NEW.`expires_at` IS OLD.`expires_at`
 AND NEW.`resolution_fence` IS OLD.`resolution_fence`
 AND NEW.`created_at` IS OLD.`created_at`
 AND NEW.`resolved_at` IS OLD.`resolved_at`
 AND NEW.`cancelled_at` IS OLD.`cancelled_at`
 AND NEW.`expired_at` IS OLD.`expired_at`
 AND OLD.target_type='user' AND OLD.status='open' AND NEW.version=OLD.version+1
 AND NEW.target_type IN ('tedi','external_agent')
 AND json_type(OLD.metadata,'$.delegatedApproval') IS NULL
 AND json_remove(NEW.metadata,'$.delegatedApproval') IS json(OLD.metadata)
 AND json_extract(NEW.metadata,'$.delegatedApproval.ownerId') IS OLD.target_id
 AND json_extract(NEW.metadata,'$.delegatedApproval.actorType') IS NEW.target_type
 AND json_extract(NEW.metadata,'$.delegatedApproval.actorId') IS NEW.target_id
 AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=OLD.org_id AND json_extract(o.metadata,'$.delegatedApprovals.enabled')=1
  AND ((NEW.target_type='tedi' AND EXISTS (SELECT 1 FROM tedis t WHERE t.organization_id=OLD.org_id AND t.id=NEW.target_id AND t.owner_user_id=OLD.target_id AND t.status='active' AND t.retired_at IS NULL))
   OR (NEW.target_type='external_agent' AND EXISTS (SELECT 1 FROM json_each(o.metadata,'$.delegatedApprovals.leadAgents') lead JOIN external_agent_principals a ON a.organization_id=OLD.org_id AND a.id=lead.value AND a.status='active' WHERE lead.key=OLD.target_id AND lead.value=NEW.target_id))))
 AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=OLD.org_id AND m.user_id=OLD.target_id AND m.status='active'))
 AND NOT (NEW.`id` IS OLD.`id`
 AND NEW.`org_id` IS OLD.`org_id`
 AND NEW.`work_item_id` IS OLD.`work_item_id`
 AND NEW.`case_id` IS OLD.`case_id`
 AND NEW.`project_id` IS OLD.`project_id`
 AND NEW.`kind` IS OLD.`kind`
 AND NEW.`subject` IS OLD.`subject`
 AND NEW.`prompt` IS OLD.`prompt`
 AND NEW.`creator_type` IS OLD.`creator_type`
 AND NEW.`creator_id` IS OLD.`creator_id`
 AND NEW.`creator_session_id` IS OLD.`creator_session_id`
 AND NEW.`creator_external_session_key` IS OLD.`creator_external_session_key`
 AND NEW.`target_type` IS OLD.`target_type`
 AND NEW.`target_id` IS OLD.`target_id`
 AND NEW.`status` IS OLD.`status`
 AND NEW.`due_at` IS OLD.`due_at`
 AND NEW.`expires_at` IS OLD.`expires_at`
 AND NEW.`resolution_fence` IS OLD.`resolution_fence`
 AND NEW.`created_at` IS OLD.`created_at`
 AND NEW.`resolved_at` IS OLD.`resolved_at`
 AND NEW.`cancelled_at` IS OLD.`cancelled_at`
 AND NEW.`expired_at` IS OLD.`expired_at`
 AND NEW.`version` IS OLD.`version`
 AND OLD.target_type='user' AND OLD.status IN ('open','resolved')
 AND OLD.creator_type IN ('user','system')
 AND json_remove(NEW.metadata,'$.followThrough') IS json_remove(OLD.metadata,'$.followThrough')
 AND json_remove(coalesce(json_extract(NEW.metadata,'$.followThrough'),'{}'),
  '$.reviewWakeVersion','$.reviewRunId','$.continuationWakeAt','$.continuationRunId','$.continuationRetryAt')
 IS json_remove(coalesce(json_extract(OLD.metadata,'$.followThrough'),'{}'),
  '$.reviewWakeVersion','$.reviewRunId','$.continuationWakeAt','$.continuationRunId','$.continuationRetryAt'))
 AND NOT coalesce((NEW.id IS OLD.id AND NEW.org_id IS OLD.org_id
 AND NEW.work_item_id IS OLD.work_item_id AND NEW.case_id IS OLD.case_id AND NEW.project_id IS OLD.project_id
 AND NEW.kind IS OLD.kind AND OLD.kind='question'
 AND NEW.subject IS OLD.subject AND NEW.prompt IS OLD.prompt
 AND NEW.creator_type IS OLD.creator_type AND NEW.creator_id IS OLD.creator_id
 AND NEW.creator_session_id IS OLD.creator_session_id AND NEW.creator_external_session_key IS OLD.creator_external_session_key
 AND NEW.target_type IS OLD.target_type AND NEW.target_id IS OLD.target_id
 AND NEW.status IS OLD.status AND OLD.status='open'
 AND NEW.due_at IS OLD.due_at AND NEW.expires_at IS OLD.expires_at
 AND NEW.resolution_fence IS OLD.resolution_fence AND NEW.created_at IS OLD.created_at
 AND NEW.resolved_at IS OLD.resolved_at AND NEW.cancelled_at IS OLD.cancelled_at AND NEW.expired_at IS OLD.expired_at
 AND NEW.version=OLD.version+1
 AND json_remove(NEW.metadata,'$.commitmentKey','$.dedupeKey','$.decisionClass')
 IS json_remove(OLD.metadata,'$.commitmentKey','$.dedupeKey','$.decisionClass')
 AND (json_extract(NEW.metadata,'$.commitmentKey')='interaction:' || OLD.id
  OR (json_extract(NEW.metadata,'$.commitmentKey')='work:' || OLD.work_item_id
   AND (OLD.subject LIKE 'Follow up:%' OR json_extract(OLD.metadata,'$.commitmentKey') IS NOT NULL)))
 AND json_type(NEW.metadata,'$.dedupeKey')='text'
 AND json_extract(NEW.metadata,'$.dedupeKey') IS NOT json_extract(OLD.metadata,'$.dedupeKey')
 AND json_extract(NEW.metadata,'$.dedupeKey')=json_extract(NEW.metadata,'$.commitmentKey') || ':' || substr(json_extract(NEW.metadata,'$.dedupeKey'),-10)
 AND substr(json_extract(NEW.metadata,'$.dedupeKey'),-10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
 AND date(substr(json_extract(NEW.metadata,'$.dedupeKey'),-10)) IS NOT NULL
 AND json_extract(NEW.metadata,'$.decisionClass') IN ('deadline.owner.commitment','personal.proposal.commitment')
 AND json_extract(OLD.metadata,'$.decisionDeck.kind') IS NOT 'approval'
 AND json_extract(OLD.metadata,'$.approvalOperation') IS NULL),0)
 AND NOT coalesce((NEW.id IS OLD.id AND NEW.org_id IS OLD.org_id
 AND NEW.work_item_id IS OLD.work_item_id AND NEW.case_id IS OLD.case_id AND NEW.project_id IS OLD.project_id
 AND NEW.kind IS OLD.kind AND NEW.subject IS OLD.subject AND NEW.prompt IS OLD.prompt
 AND NEW.creator_type IS OLD.creator_type AND NEW.creator_id IS OLD.creator_id
 AND NEW.creator_session_id IS OLD.creator_session_id AND NEW.creator_external_session_key IS OLD.creator_external_session_key
 AND NEW.target_type IS OLD.target_type AND NEW.target_id IS OLD.target_id
 AND NEW.status IS OLD.status AND OLD.status='resolved'
 AND NEW.due_at IS OLD.due_at AND NEW.expires_at IS OLD.expires_at
 AND NEW.resolution_fence IS OLD.resolution_fence AND NEW.created_at IS OLD.created_at
 AND NEW.resolved_at IS OLD.resolved_at AND NEW.cancelled_at IS OLD.cancelled_at AND NEW.expired_at IS OLD.expired_at
 AND NEW.version IS OLD.version
 AND json_type(OLD.metadata,'$.delegatedApproval')='object'
 AND json_type(OLD.metadata,'$.delegatedApprovalUndoneAt') IS NULL
 AND json_type(NEW.metadata,'$.delegatedApprovalUndoneAt')='text'
 AND json_type(NEW.metadata,'$.delegatedApprovalUndoId')='text'
 AND json_remove(NEW.metadata,'$.delegatedApprovalUndoneAt','$.delegatedApprovalUndoId') IS json(OLD.metadata)),0)
BEGIN
 SELECT RAISE(ABORT,'invalid interaction delegation') WHERE
  OLD.`kind`<>'question' OR OLD.`status`<>'open' OR NEW.`status`<>'open' OR
  OLD.`target_type`<>'user' OR NEW.`target_type`<>'tedi' OR NEW.`version`<>OLD.`version`+1 OR
  NEW.`resolution_fence` IS NOT OLD.`resolution_fence` OR
  NEW.`resolved_at` IS NOT OLD.`resolved_at` OR NEW.`cancelled_at` IS NOT OLD.`cancelled_at` OR NEW.`expired_at` IS NOT OLD.`expired_at` OR
  json_type(OLD.`metadata`,'$.delegation') IS NOT NULL OR
  json_type(NEW.`metadata`,'$.delegation') IS NOT 'object' OR
  json_extract(NEW.`metadata`,'$.delegation.fromType') IS NOT 'user' OR
  json_extract(NEW.`metadata`,'$.delegation.fromId') IS NOT OLD.`target_id` OR
  json_extract(NEW.`metadata`,'$.delegation.toTediId') IS NOT NEW.`target_id` OR
  json_type(NEW.`metadata`,'$.delegation.delegatedAt') IS NOT 'text' OR
  julianday(json_extract(NEW.`metadata`,'$.delegation.delegatedAt')) IS NULL OR
  json_extract(NEW.`metadata`,'$.delegation.delegatedAt')<OLD.`created_at` OR
  (OLD.`expires_at` IS NOT NULL AND OLD.`expires_at`<=json_extract(NEW.`metadata`,'$.delegation.delegatedAt')) OR
  json_remove(NEW.`metadata`,'$.delegation')<>json(OLD.`metadata`) OR
  NOT EXISTS(SELECT 1 FROM `organization_members` m WHERE m.`organization_id`=OLD.`org_id` AND m.`user_id`=OLD.`target_id` AND m.`status`='active') OR
  NOT EXISTS(SELECT 1 FROM `tedis` t WHERE t.`organization_id`=NEW.`org_id` AND t.`id`=NEW.`target_id` AND t.`status`='active' AND t.`retired_at` IS NULL);
 SELECT RAISE(ABORT,'interaction immutable fields changed') WHERE NEW.`id`<>OLD.`id` OR NEW.`org_id`<>OLD.`org_id` OR NEW.`work_item_id` IS NOT OLD.`work_item_id` OR NEW.`case_id` IS NOT OLD.`case_id` OR NEW.`project_id` IS NOT OLD.`project_id` OR NEW.`kind`<>OLD.`kind` OR NEW.`subject`<>OLD.`subject` OR NEW.`prompt`<>OLD.`prompt` OR NEW.`creator_type`<>OLD.`creator_type` OR NEW.`creator_id`<>OLD.`creator_id` OR NEW.`creator_session_id` IS NOT OLD.`creator_session_id` OR NEW.`creator_external_session_key` IS NOT OLD.`creator_external_session_key` OR NEW.`due_at` IS NOT OLD.`due_at` OR NEW.`expires_at` IS NOT OLD.`expires_at` OR NEW.`created_at`<>OLD.`created_at`;
END;
