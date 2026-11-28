-- Port the two D1 work_interaction_delegation_guard carve-outs that postdate
-- the original Postgres port: commitment reminder annotation on open
-- questions (drizzle/20261126071520_commitment_reminder_annotation) and the
-- one-time delegated approval undo stamp on resolved delegated interactions
-- (drizzle/20261128144222_work_interaction_delegated_undo_guard). All other
-- guard conditions are unchanged.
BEGIN;

CREATE OR REPLACE FUNCTION work_interaction_delegation_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $body$
BEGIN
IF (NEW.target_type IS DISTINCT FROM OLD.target_type OR NEW.target_id IS DISTINCT FROM OLD.target_id OR NEW.metadata IS DISTINCT FROM OLD.metadata
) AND NOT (NEW.target_type IS NOT DISTINCT FROM OLD.target_type AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND NEW.metadata IS DISTINCT FROM OLD.metadata
 AND OLD.target_type='user' AND OLD.creator_type IN ('tedi','external_agent')
 AND (NEW.metadata #- '{notification}' #- '{followThrough}') IS NOT DISTINCT FROM (OLD.metadata #- '{notification}' #- '{followThrough}') OR (NEW.target_type IS NOT DISTINCT FROM OLD.target_type AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND OLD.status='open' AND NEW.status='open' AND OLD.target_type='user'
 AND NEW.version=OLD.version+1
 AND (NEW.metadata #- '{cardContent}' #- '{cardRevision}' #- '{proposal}') IS NOT DISTINCT FROM (OLD.metadata #- '{cardContent}' #- '{cardRevision}' #- '{proposal}')
 AND ((NEW.metadata #>> '{cardRevision}'))::numeric=coalesce(((OLD.metadata #>> '{cardRevision}'))::numeric,1)+1
 AND EXISTS (SELECT 1 FROM work_interaction_card_revisions r WHERE r.org_id=OLD.org_id AND r.request_id=OLD.id AND r.revision=((NEW.metadata #>> '{cardRevision}'))::numeric AND r.body=(NEW.metadata #>> '{cardContent}') AND ((r.proposal IS NULL AND (NEW.metadata #> '{proposal}') IS NOT DISTINCT FROM (OLD.metadata #> '{proposal}')) OR (r.proposal IS NOT NULL AND (r.proposal)::jsonb IS NOT DISTINCT FROM ((NEW.metadata #> '{proposal}'))::jsonb)))) OR (NEW.target_type IS NOT DISTINCT FROM OLD.target_type AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND OLD.creator_type='system' AND OLD.target_type='user' AND OLD.status='open' AND NEW.status='open' AND NEW.version=OLD.version
 AND (NEW.metadata #- '{followThrough}') IS NOT DISTINCT FROM (OLD.metadata #- '{followThrough}')
 AND EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=OLD.org_id AND r.interaction_id=OLD.id AND r.resolved_request_version=OLD.version AND (r.metadata #>> '{cardAction}')='ask_changes')))
 AND NOT (NEW.target_type IS NOT DISTINCT FROM OLD.target_type AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND OLD.target_type='user' AND OLD.status IN ('open','cancelled') AND NEW.status IN ('open','cancelled')
 AND NEW.version=OLD.version+1
 AND (NEW.metadata #- '{cardContent}' #- '{cardRevision}' #- '{proposal}' #- '{curation}') IS NOT DISTINCT FROM (OLD.metadata #- '{cardContent}' #- '{cardRevision}' #- '{proposal}' #- '{curation}')
 AND ((NEW.metadata #>> '{cardRevision}'))::numeric=coalesce(((OLD.metadata #>> '{cardRevision}'))::numeric,1)+1
 AND (NEW.metadata #>> '{curation,schema}')='tedix.deck-curation.v1'
 AND (NEW.metadata #>> '{curation,status}')=NEW.status
 AND EXISTS (SELECT 1 FROM work_interaction_card_revisions r WHERE r.org_id=OLD.org_id AND r.request_id=OLD.id
  AND r.revision=((NEW.metadata #>> '{cardRevision}'))::numeric AND r.body=(NEW.metadata #>> '{cardContent}')
  AND (r.instruction IS NOT NULL) AND (r.instruction)::jsonb=((NEW.metadata #> '{curation}'))::jsonb
  AND ((r.cause='agent_rewrite' AND OLD.status='open') OR (r.cause='restore' AND (OLD.metadata #>> '{curation,schema}')='tedix.deck-curation.v1'))
  AND ((r.proposal IS NULL AND (NEW.metadata #> '{proposal}') IS NOT DISTINCT FROM (OLD.metadata #> '{proposal}')) OR (r.proposal IS NOT NULL AND (r.proposal)::jsonb IS NOT DISTINCT FROM ((NEW.metadata #> '{proposal}'))::jsonb))))
 AND NOT (NEW.id IS NOT DISTINCT FROM OLD.id
 AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
 AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
 AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
 AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
 AND NEW.kind IS NOT DISTINCT FROM OLD.kind
 AND NEW.subject IS NOT DISTINCT FROM OLD.subject
 AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
 AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type
 AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
 AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id
 AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
 AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
 AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at
 AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
 AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
 AND OLD.target_type='user' AND OLD.status='open' AND NEW.status='expired'
 AND NEW.version=OLD.version+1
 AND NEW.resolution_fence IS NOT NULL AND NEW.resolution_fence IS DISTINCT FROM OLD.resolution_fence
 AND NEW.resolved_at IS NULL AND NEW.cancelled_at IS NULL
 AND NEW.expired_at=(NEW.metadata #>> '{supersession,at}')
 AND extract(epoch FROM (NEW.expired_at)::timestamptz)>=extract(epoch FROM (OLD.created_at)::timestamptz)
 AND (NEW.metadata #- '{supersession}') IS NOT DISTINCT FROM (OLD.metadata #- '{supersession}')
 AND (CASE jsonb_typeof((NEW.metadata #> '{supersession}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{supersession}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{supersession}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{supersession}')) END)='object'
 AND (CASE jsonb_typeof((NEW.metadata #> '{supersession,at}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{supersession,at}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{supersession,at}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{supersession,at}')) END)='text'
 AND (CASE jsonb_typeof((NEW.metadata #> '{supersession,supersededBy}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{supersession,supersededBy}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{supersession,supersededBy}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{supersession,supersededBy}')) END)='text'
 AND (NEW.metadata #>> '{supersession,reason}')='newer_support_draft'
 AND (CASE jsonb_typeof((OLD.metadata #> '{supportTicketId}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{supportTicketId}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{supportTicketId}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{supportTicketId}')) END)='text'
 AND (CASE jsonb_typeof((OLD.metadata #> '{supportVersion}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{supportVersion}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{supportVersion}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{supportVersion}')) END)='integer'
 AND ((OLD.metadata #>> '{source}')='support-draft' OR (
  (OLD.metadata #>> '{source}')='night-source-adapter'
  AND (OLD.metadata #>> '{originalSource}')='support-work-draft'
  AND (OLD.metadata #>> '{sourceKey}')='support-draft:' || (OLD.metadata #>> '{supportTicketId}') || ':' || ((OLD.metadata #>> '{supportVersion}'))::numeric
  AND (OLD.metadata #>> '{decisionDeck,classId}')='support.reply'
  AND (OLD.metadata #>> '{decisionDeck,kind}')='outbound'))
 AND EXISTS (SELECT 1 FROM work_interactions newer WHERE
  newer.id=(NEW.metadata #>> '{supersession,supersededBy}')
  AND newer.org_id=OLD.org_id AND newer.target_type=OLD.target_type AND newer.target_id=OLD.target_id
  AND (newer.metadata #>> '{source}')='support-draft'
  AND (newer.metadata #>> '{supportTicketId}')=(OLD.metadata #>> '{supportTicketId}')
  AND (CASE jsonb_typeof((newer.metadata #> '{supportVersion}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((newer.metadata #> '{supportVersion}'))::text WHEN 'number' THEN CASE WHEN ((newer.metadata #> '{supportVersion}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((newer.metadata #> '{supportVersion}')) END)='integer'
  AND ((newer.metadata #>> '{supportVersion}'))::numeric>((OLD.metadata #>> '{supportVersion}'))::numeric))
 AND NOT (NEW.id IS NOT DISTINCT FROM OLD.id
 AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
 AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
 AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
 AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
 AND NEW.kind IS NOT DISTINCT FROM OLD.kind
 AND NEW.status IS NOT DISTINCT FROM OLD.status
 AND NEW.subject IS NOT DISTINCT FROM OLD.subject
 AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
 AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type
 AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
 AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id
 AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
 AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
 AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at
 AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
 AND NEW.resolution_fence IS NOT DISTINCT FROM OLD.resolution_fence
 AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
 AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
 AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at
 AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at
 AND NEW.version IS NOT DISTINCT FROM OLD.version
 AND OLD.target_type='user' AND OLD.status='open'
 AND (NEW.metadata #- '{followThrough}') IS NOT DISTINCT FROM (OLD.metadata #- '{followThrough}')
 AND (coalesce((NEW.metadata #> '{followThrough}'),'{}') #- '{snoozedUntil}') IS NOT DISTINCT FROM (coalesce((OLD.metadata #> '{followThrough}'),'{}') #- '{snoozedUntil}')
 AND (CASE jsonb_typeof((NEW.metadata #> '{followThrough,snoozedUntil}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{followThrough,snoozedUntil}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{followThrough,snoozedUntil}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{followThrough,snoozedUntil}')) END)='text'
 AND extract(epoch FROM ((NEW.metadata #>> '{followThrough,snoozedUntil}'))::timestamptz) IS NOT NULL)
 AND NOT (NEW.id IS NOT DISTINCT FROM OLD.id
 AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
 AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
 AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
 AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
 AND NEW.kind IS NOT DISTINCT FROM OLD.kind
 AND NEW.subject IS NOT DISTINCT FROM OLD.subject
 AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
 AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type
 AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
 AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id
 AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
 AND NEW.status IS NOT DISTINCT FROM OLD.status
 AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at
 AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
 AND NEW.resolution_fence IS NOT DISTINCT FROM OLD.resolution_fence
 AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
 AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
 AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at
 AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at
 AND OLD.kind='coordination' AND OLD.target_type='tedi' AND NEW.target_type='user'
 AND OLD.status='open' AND NEW.version=OLD.version+1
 AND (CASE jsonb_typeof((OLD.metadata #> '{ownershipRoute}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{ownershipRoute}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{ownershipRoute}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{ownershipRoute}')) END) IS NULL
 AND (NEW.metadata #- '{ownershipRoute}') IS NOT DISTINCT FROM (OLD.metadata)::jsonb
 AND (NEW.metadata #>> '{ownershipRoute,fromTediId}') IS NOT DISTINCT FROM OLD.target_id
 AND (NEW.metadata #>> '{ownershipRoute,recipientId}') IS NOT DISTINCT FROM NEW.target_id
 AND EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=OLD.org_id AND w.id=OLD.work_item_id AND w.disposition='proposed'
  AND w.accountable_owner_id IS NULL AND w.steward_type='tedi' AND w.steward_id=OLD.target_id)
 AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=OLD.org_id AND m.user_id=NEW.target_id
  AND m.kind='human' AND m.status='active' AND m.role IN ('owner','admin')))
 AND NOT (NEW.id IS NOT DISTINCT FROM OLD.id
 AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
 AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
 AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
 AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
 AND NEW.kind IS NOT DISTINCT FROM OLD.kind
 AND NEW.subject IS NOT DISTINCT FROM OLD.subject
 AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
 AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type
 AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
 AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id
 AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
 AND NEW.status IS NOT DISTINCT FROM OLD.status
 AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at
 AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
 AND NEW.resolution_fence IS NOT DISTINCT FROM OLD.resolution_fence
 AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
 AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
 AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at
 AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at
 AND OLD.target_type='user' AND OLD.status='open' AND NEW.version=OLD.version+1
 AND NEW.target_type IN ('tedi','external_agent')
 AND (CASE jsonb_typeof((OLD.metadata #> '{delegatedApproval}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{delegatedApproval}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{delegatedApproval}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{delegatedApproval}')) END) IS NULL
 AND (NEW.metadata #- '{delegatedApproval}') IS NOT DISTINCT FROM (OLD.metadata)::jsonb
 AND (NEW.metadata #>> '{delegatedApproval,ownerId}') IS NOT DISTINCT FROM OLD.target_id
 AND (NEW.metadata #>> '{delegatedApproval,actorType}') IS NOT DISTINCT FROM NEW.target_type
 AND (NEW.metadata #>> '{delegatedApproval,actorId}') IS NOT DISTINCT FROM NEW.target_id
 AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=OLD.org_id AND (CASE (o.metadata #>> '{delegatedApprovals,enabled}') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END)=1
  AND ((NEW.target_type='tedi' AND EXISTS (SELECT 1 FROM tedis t WHERE t.organization_id=OLD.org_id AND t.id=NEW.target_id AND t.owner_user_id=OLD.target_id AND t.status='active' AND t.retired_at IS NULL))
   OR (NEW.target_type='external_agent' AND EXISTS (SELECT 1 FROM jsonb_each_text(o.metadata #> '{delegatedApprovals,leadAgents}') lead JOIN external_agent_principals a ON a.organization_id=OLD.org_id AND a.id=lead.value AND a.status='active' WHERE lead.key=OLD.target_id AND lead.value=NEW.target_id))))
 AND EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=OLD.org_id AND m.user_id=OLD.target_id AND m.status='active'))
 AND NOT (NEW.id IS NOT DISTINCT FROM OLD.id
 AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
 AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
 AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
 AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
 AND NEW.kind IS NOT DISTINCT FROM OLD.kind
 AND NEW.subject IS NOT DISTINCT FROM OLD.subject
 AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
 AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type
 AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
 AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id
 AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
 AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
 AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
 AND NEW.status IS NOT DISTINCT FROM OLD.status
 AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at
 AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
 AND NEW.resolution_fence IS NOT DISTINCT FROM OLD.resolution_fence
 AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
 AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
 AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at
 AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at
 AND NEW.version IS NOT DISTINCT FROM OLD.version
 AND OLD.target_type='user' AND OLD.status IN ('open','resolved')
 AND OLD.creator_type IN ('user','system')
 AND (NEW.metadata #- '{followThrough}') IS NOT DISTINCT FROM (OLD.metadata #- '{followThrough}')
 AND (coalesce((NEW.metadata #> '{followThrough}'),'{}') #- '{reviewWakeVersion}' #- '{reviewRunId}' #- '{continuationWakeAt}' #- '{continuationRunId}' #- '{continuationRetryAt}')
 IS NOT DISTINCT FROM (coalesce((OLD.metadata #> '{followThrough}'),'{}') #- '{reviewWakeVersion}' #- '{reviewRunId}' #- '{continuationWakeAt}' #- '{continuationRunId}' #- '{continuationRetryAt}'))
 AND NOT coalesce((
NEW.id IS NOT DISTINCT FROM OLD.id
AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
AND NEW.kind IS NOT DISTINCT FROM OLD.kind AND OLD.kind='question'
AND NEW.subject IS NOT DISTINCT FROM OLD.subject AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
AND NEW.status IS NOT DISTINCT FROM OLD.status AND OLD.status='open'
AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
AND NEW.resolution_fence IS NOT DISTINCT FROM OLD.resolution_fence AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at
AND NEW.version=OLD.version+1
AND (NEW.metadata #- '{commitmentKey}' #- '{dedupeKey}' #- '{decisionClass}') IS NOT DISTINCT FROM (OLD.metadata #- '{commitmentKey}' #- '{dedupeKey}' #- '{decisionClass}')
AND ((NEW.metadata #>> '{commitmentKey}')='interaction:' || OLD.id
 OR ((NEW.metadata #>> '{commitmentKey}')='work:' || OLD.work_item_id
  AND (OLD.subject LIKE 'Follow up:%' OR (OLD.metadata #>> '{commitmentKey}') IS NOT NULL)))
AND (CASE jsonb_typeof((NEW.metadata #> '{dedupeKey}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{dedupeKey}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{dedupeKey}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{dedupeKey}')) END)='text'
AND (NEW.metadata #>> '{dedupeKey}') IS DISTINCT FROM (OLD.metadata #>> '{dedupeKey}')
AND (NEW.metadata #>> '{dedupeKey}')=(NEW.metadata #>> '{commitmentKey}') || ':' || right((NEW.metadata #>> '{dedupeKey}'),10)
AND right((NEW.metadata #>> '{dedupeKey}'),10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
AND pg_input_is_valid(right((NEW.metadata #>> '{dedupeKey}'),10),'date')
AND (NEW.metadata #>> '{decisionClass}') IN ('deadline.owner.commitment','personal.proposal.commitment')
AND (OLD.metadata #>> '{decisionDeck,kind}') IS DISTINCT FROM 'approval'
AND (OLD.metadata #>> '{approvalOperation}') IS NULL),false)
 AND NOT coalesce((
NEW.id IS NOT DISTINCT FROM OLD.id
AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
AND NEW.work_item_id IS NOT DISTINCT FROM OLD.work_item_id
AND NEW.case_id IS NOT DISTINCT FROM OLD.case_id
AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
AND NEW.kind IS NOT DISTINCT FROM OLD.kind AND NEW.subject IS NOT DISTINCT FROM OLD.subject AND NEW.prompt IS NOT DISTINCT FROM OLD.prompt
AND NEW.creator_type IS NOT DISTINCT FROM OLD.creator_type AND NEW.creator_id IS NOT DISTINCT FROM OLD.creator_id
AND NEW.creator_session_id IS NOT DISTINCT FROM OLD.creator_session_id AND NEW.creator_external_session_key IS NOT DISTINCT FROM OLD.creator_external_session_key
AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
AND NEW.status IS NOT DISTINCT FROM OLD.status AND OLD.status='resolved'
AND NEW.due_at IS NOT DISTINCT FROM OLD.due_at AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
AND NEW.resolution_fence IS NOT DISTINCT FROM OLD.resolution_fence AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at
AND NEW.version IS NOT DISTINCT FROM OLD.version
AND (CASE jsonb_typeof((OLD.metadata #> '{delegatedApproval}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{delegatedApproval}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{delegatedApproval}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{delegatedApproval}')) END)='object'
AND (CASE jsonb_typeof((OLD.metadata #> '{delegatedApprovalUndoneAt}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{delegatedApprovalUndoneAt}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{delegatedApprovalUndoneAt}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{delegatedApprovalUndoneAt}')) END) IS NULL
AND (CASE jsonb_typeof((NEW.metadata #> '{delegatedApprovalUndoneAt}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{delegatedApprovalUndoneAt}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{delegatedApprovalUndoneAt}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{delegatedApprovalUndoneAt}')) END)='text'
AND (CASE jsonb_typeof((NEW.metadata #> '{delegatedApprovalUndoId}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{delegatedApprovalUndoId}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{delegatedApprovalUndoId}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{delegatedApprovalUndoId}')) END)='text'
AND (NEW.metadata #- '{delegatedApprovalUndoneAt}' #- '{delegatedApprovalUndoId}') IS NOT DISTINCT FROM (OLD.metadata)::jsonb),false)
 THEN
IF OLD.kind<>'question' OR OLD.status<>'open' OR NEW.status<>'open' OR
  OLD.target_type<>'user' OR NEW.target_type<>'tedi' OR NEW.version<>OLD.version+1 OR
  NEW.resolution_fence IS DISTINCT FROM OLD.resolution_fence OR
  NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at OR NEW.expired_at IS DISTINCT FROM OLD.expired_at OR
  (CASE jsonb_typeof((OLD.metadata #> '{delegation}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((OLD.metadata #> '{delegation}'))::text WHEN 'number' THEN CASE WHEN ((OLD.metadata #> '{delegation}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((OLD.metadata #> '{delegation}')) END) IS NOT NULL OR
  (CASE jsonb_typeof((NEW.metadata #> '{delegation}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{delegation}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{delegation}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{delegation}')) END) IS DISTINCT FROM 'object' OR
  (NEW.metadata #>> '{delegation,fromType}') IS DISTINCT FROM 'user' OR
  (NEW.metadata #>> '{delegation,fromId}') IS DISTINCT FROM OLD.target_id OR
  (NEW.metadata #>> '{delegation,toTediId}') IS DISTINCT FROM NEW.target_id OR
  (CASE jsonb_typeof((NEW.metadata #> '{delegation,delegatedAt}')) WHEN 'string' THEN 'text' WHEN 'boolean' THEN ((NEW.metadata #> '{delegation,delegatedAt}'))::text WHEN 'number' THEN CASE WHEN ((NEW.metadata #> '{delegation,delegatedAt}'))::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof((NEW.metadata #> '{delegation,delegatedAt}')) END) IS DISTINCT FROM 'text' OR
  extract(epoch FROM ((NEW.metadata #>> '{delegation,delegatedAt}'))::timestamptz) IS NULL OR
  (NEW.metadata #>> '{delegation,delegatedAt}')<OLD.created_at OR
  (OLD.expires_at IS NOT NULL AND OLD.expires_at<=(NEW.metadata #>> '{delegation,delegatedAt}')) OR
  (NEW.metadata #- '{delegation}')<>(OLD.metadata)::jsonb OR
  NOT EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id=OLD.org_id AND m.user_id=OLD.target_id AND m.status='active') OR
  NOT EXISTS(SELECT 1 FROM tedis t WHERE t.organization_id=NEW.org_id AND t.id=NEW.target_id AND t.status='active' AND t.retired_at IS NULL) THEN
 RAISE EXCEPTION 'invalid interaction delegation' USING ERRCODE = '23514';
 END IF;
IF NEW.id<>OLD.id OR NEW.org_id<>OLD.org_id OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id OR NEW.case_id IS DISTINCT FROM OLD.case_id OR NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.kind<>OLD.kind OR NEW.subject<>OLD.subject OR NEW.prompt<>OLD.prompt OR NEW.creator_type<>OLD.creator_type OR NEW.creator_id<>OLD.creator_id OR NEW.creator_session_id IS DISTINCT FROM OLD.creator_session_id OR NEW.creator_external_session_key IS DISTINCT FROM OLD.creator_external_session_key OR NEW.due_at IS DISTINCT FROM OLD.due_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at<>OLD.created_at THEN
 RAISE EXCEPTION 'interaction immutable fields changed' USING ERRCODE = '23514';
 END IF;
END IF;
RETURN NEW;
END;
$body$;

COMMIT;
