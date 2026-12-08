-- A sent-back landing does not release dependencies or count as a result awaiting verification.
-- Keep in sync with packages/db/src/queries/work-items/dependency-readiness.ts.

CREATE OR REPLACE FUNCTION work_admission_insert_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM organizations WHERE id=NEW.org_id FOR NO KEY UPDATE;
 IF NOT EXISTS(SELECT 1 FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id AND wi.version=NEW.work_item_version AND wi.admission_spec_revision=NEW.admission_spec_revision AND wi.disposition='accepted') THEN
  RAISE EXCEPTION 'stale admission specification' USING ERRCODE='23514';
 END IF;
 IF NEW.expires_at<=NEW.decided_at THEN
  RAISE EXCEPTION 'expired admission' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id AND (wi.handed_in_at IS NOT NULL OR wi.metadata->>'reviewExcludedSessionId'=NEW.executor_session_id OR wi.metadata->>'reviewExcludedSessionKey'=NEW.external_session_key)) THEN
  RAISE EXCEPTION 'Work is waiting on independent review' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_item_relations rel JOIN work_items prerequisite ON prerequisite.org_id=rel.org_id AND prerequisite.id=rel.from_work_item_id WHERE rel.org_id=NEW.org_id AND rel.to_work_item_id=NEW.work_item_id AND rel.relation_type='blocks' AND prerequisite.disposition NOT IN ('completed','cancelled') AND (COALESCE(rel.metadata->>'requiresVerification' = 'true', false) OR NOT ((prerequisite.handed_in_at IS NOT NULL AND prerequisite.review_policy <> 'approval' AND NOT COALESCE((SELECT landing.outcome = 'landed_unverified' AND NOT EXISTS (
                        SELECT 1 FROM work_events decision
                        WHERE decision.attempt_id = landing.id
                            AND decision.event_type = 'work.hand_in_sent_back'
                    ) FROM work_attempts landing WHERE landing.org_id = rel.org_id AND landing.work_item_id = rel.from_work_item_id AND landing.finished_at IS NOT NULL AND landing.metadata #>> '{settlement,mode}' IN ('commit','existing_commits','repository_commit','verified_existing') AND (landing.outcome='landed_unverified' OR (landing.outcome='rejected' AND landing.metadata #>> '{failureCategory}'='acceptance_failed')) ORDER BY landing.attempt_number DESC LIMIT 1), false)) OR (COALESCE((SELECT landing.outcome = 'landed_unverified' AND NOT EXISTS (
                        SELECT 1 FROM work_events decision
                        WHERE decision.attempt_id = landing.id
                            AND decision.event_type = 'work.hand_in_sent_back'
                    ) FROM work_attempts landing WHERE landing.org_id = rel.org_id AND landing.work_item_id = rel.from_work_item_id AND landing.finished_at IS NOT NULL AND landing.metadata #>> '{settlement,mode}' IN ('commit','existing_commits','repository_commit','verified_existing') AND (landing.outcome='landed_unverified' OR (landing.outcome='rejected' AND landing.metadata #>> '{failureCategory}'='acceptance_failed')) ORDER BY landing.attempt_number DESC LIMIT 1), false) AND prerequisite.disposition = 'accepted' AND (prerequisite.handed_in_at IS NULL OR prerequisite.review_policy <> 'approval') AND EXISTS (SELECT 1 FROM work_items dependent WHERE dependent.org_id = rel.org_id AND dependent.id = rel.to_work_item_id AND dependent.risk_level IN ('low','medium')))))) THEN
  RAISE EXCEPTION 'admission dependency blocked' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_attempts a WHERE a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.runtime_state IN ('queued','running','waiting','retrying') AND (a.expires_at IS NULL OR a.expires_at>NEW.decided_at)) THEN
  RAISE EXCEPTION 'work already running' USING ERRCODE='23514';
 END IF;
 IF NEW.executor_type='tedi' AND NOT EXISTS(SELECT 1 FROM tedis t WHERE t.organization_id=NEW.org_id AND t.id=NEW.executor_id AND t.retired_at IS NULL) THEN
  RAISE EXCEPTION 'inactive tedi executor' USING ERRCODE='23514';
 END IF;
 IF NEW.executor_type='external_agent' AND NOT EXISTS(SELECT 1 FROM external_agent_sessions s JOIN external_agent_principals p ON p.organization_id=s.organization_id AND p.id=s.principal_id WHERE s.organization_id=NEW.org_id AND s.principal_id=NEW.executor_id AND s.id=NEW.executor_session_id AND s.external_session_key=NEW.external_session_key AND s.status='active' AND p.status='active') THEN
  RAISE EXCEPTION 'inactive external executor session' USING ERRCODE='23514';
 END IF;
 IF EXISTS(
  SELECT 1 FROM jsonb_array_elements_text((SELECT wi.required_capabilities FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)) required
  WHERE NOT EXISTS(SELECT 1 FROM org_capabilities c JOIN capability_links l ON l.organization_id=c.organization_id AND l.capability_id=c.id WHERE c.organization_id=NEW.org_id AND c.status='active' AND (lower(replace(replace(replace(replace(c.id,'_','-'),'.','-'),':','-'),' ','-'))=lower(replace(replace(replace(replace(required.value,'_','-'),'.','-'),':','-'),' ','-')) OR lower(replace(replace(replace(replace(c.slug,'_','-'),'.','-'),':','-'),' ','-'))=lower(replace(replace(replace(replace(required.value,'_','-'),'.','-'),':','-'),' ','-'))) AND l.entity_kind=NEW.executor_type AND l.entity_id=NEW.executor_id)
 ) THEN
  RAISE EXCEPTION 'executor capability missing' USING ERRCODE='23514';
 END IF;
 IF NOT (EXISTS (SELECT 1 FROM work_items child
  JOIN work_items parent ON parent.org_id=child.org_id AND parent.id=child.parent_work_item_id
  JOIN work_attempts parent_attempt ON parent_attempt.org_id=parent.org_id AND parent_attempt.work_item_id=parent.id AND parent_attempt.id=child.metadata #>> '{childDelegation,parentAttemptId}'
  JOIN work_admissions parent_admission ON parent_admission.id=parent_attempt.admission_id AND parent_admission.org_id=parent.org_id AND parent_admission.work_item_id=parent.id AND parent_admission.decision='admitted' AND parent_admission.admission_spec_revision=parent.admission_spec_revision
  JOIN organizations org ON org.id=child.org_id
  WHERE child.org_id=NEW.org_id AND child.id=NEW.work_item_id AND parent.disposition IN ('accepted','completed')
  AND child.metadata #>> '{childDelegation,parentRevision}'=parent.admission_spec_revision
  AND child.metadata #>> '{childDelegation,approvalMode}'='auto'
  AND coalesce(org.metadata #>> '{workDelegation,approvalMode}','auto')='auto'
  AND child.risk_level=parent.risk_level
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(child.required_capabilities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(parent.required_capabilities) p))
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(parent.required_authorities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(child.required_authorities) p))
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(child.required_authorities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(parent.required_authorities) p))
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(parent.required_capabilities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(child.required_capabilities) p))
 )) AND EXISTS(
  SELECT 1 FROM (
   SELECT value AS authority FROM jsonb_array_elements_text((SELECT wi.required_authorities FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id))
   UNION ALL SELECT 'risk:high' WHERE (SELECT wi.risk_level FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)='high'
   UNION ALL SELECT 'risk:critical' WHERE (SELECT wi.risk_level FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)='critical'
  ) required WHERE NOT EXISTS(SELECT 1 FROM work_approval_proposals p JOIN work_approval_decisions d ON d.proposal_id=p.id AND d.decision='approved' AND d.resolved_proposal_version=p.version WHERE p.org_id=NEW.org_id AND p.work_item_id=NEW.work_item_id AND p.work_item_version BETWEEN COALESCE((SELECT (e.payload #>> '{planningApproval,fromVersion}')::bigint FROM work_events e WHERE e.org_id=NEW.org_id AND e.work_item_id=NEW.work_item_id AND e.event_type='work.specification_updated' AND (e.payload #>> '{planningApproval,toVersion}')::bigint=NEW.work_item_version AND (e.payload #>> '{planningApproval,admissionSpecRevision}')=NEW.admission_spec_revision ORDER BY e.sequence DESC LIMIT 1), NEW.work_item_version) AND NEW.work_item_version AND p.action='admission' AND p.authority_key=required.authority AND p.status='approved' AND p.expires_at>NEW.decided_at)
 ) THEN
  RAISE EXCEPTION 'admission approval missing' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_attempt_admission_insert_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM organizations WHERE id=NEW.org_id FOR NO KEY UPDATE;
 IF NEW.admission_id IS NULL OR NOT EXISTS(
  SELECT 1 FROM work_admissions a JOIN work_items wi ON wi.org_id=a.org_id AND wi.id=a.work_item_id
  WHERE a.id=NEW.admission_id AND a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.decision='admitted' AND NEW.expires_at IS NOT NULL AND a.expires_at=NEW.expires_at AND a.expires_at>NEW.started_at AND a.executor_type=NEW.executor_type AND a.executor_id=NEW.executor_id AND a.executor_session_id IS NOT DISTINCT FROM NEW.executor_session_id AND a.external_session_key IS NOT DISTINCT FROM NEW.external_session_key AND wi.version=a.work_item_version AND wi.admission_spec_revision=a.admission_spec_revision AND wi.disposition='accepted'
 ) THEN
  RAISE EXCEPTION 'attempt does not match active admission' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id AND (wi.handed_in_at IS NOT NULL OR wi.metadata->>'reviewExcludedSessionId'=NEW.executor_session_id OR wi.metadata->>'reviewExcludedSessionKey'=NEW.external_session_key)) THEN
  RAISE EXCEPTION 'Work is waiting on independent review' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_item_relations rel JOIN work_items prerequisite ON prerequisite.org_id=rel.org_id AND prerequisite.id=rel.from_work_item_id WHERE rel.org_id=NEW.org_id AND rel.to_work_item_id=NEW.work_item_id AND rel.relation_type='blocks' AND prerequisite.disposition NOT IN ('completed','cancelled') AND (COALESCE(rel.metadata->>'requiresVerification' = 'true', false) OR NOT ((prerequisite.handed_in_at IS NOT NULL AND prerequisite.review_policy <> 'approval' AND NOT COALESCE((SELECT landing.outcome = 'landed_unverified' AND NOT EXISTS (
                        SELECT 1 FROM work_events decision
                        WHERE decision.attempt_id = landing.id
                            AND decision.event_type = 'work.hand_in_sent_back'
                    ) FROM work_attempts landing WHERE landing.org_id = rel.org_id AND landing.work_item_id = rel.from_work_item_id AND landing.finished_at IS NOT NULL AND landing.metadata #>> '{settlement,mode}' IN ('commit','existing_commits','repository_commit','verified_existing') AND (landing.outcome='landed_unverified' OR (landing.outcome='rejected' AND landing.metadata #>> '{failureCategory}'='acceptance_failed')) ORDER BY landing.attempt_number DESC LIMIT 1), false)) OR (COALESCE((SELECT landing.outcome = 'landed_unverified' AND NOT EXISTS (
                        SELECT 1 FROM work_events decision
                        WHERE decision.attempt_id = landing.id
                            AND decision.event_type = 'work.hand_in_sent_back'
                    ) FROM work_attempts landing WHERE landing.org_id = rel.org_id AND landing.work_item_id = rel.from_work_item_id AND landing.finished_at IS NOT NULL AND landing.metadata #>> '{settlement,mode}' IN ('commit','existing_commits','repository_commit','verified_existing') AND (landing.outcome='landed_unverified' OR (landing.outcome='rejected' AND landing.metadata #>> '{failureCategory}'='acceptance_failed')) ORDER BY landing.attempt_number DESC LIMIT 1), false) AND prerequisite.disposition = 'accepted' AND (prerequisite.handed_in_at IS NULL OR prerequisite.review_policy <> 'approval') AND EXISTS (SELECT 1 FROM work_items dependent WHERE dependent.org_id = rel.org_id AND dependent.id = rel.to_work_item_id AND dependent.risk_level IN ('low','medium')))))) THEN
  RAISE EXCEPTION 'attempt dependency blocked' USING ERRCODE='23514';
 END IF;
 IF NEW.executor_type='tedi' AND NOT EXISTS(SELECT 1 FROM tedis t WHERE t.organization_id=NEW.org_id AND t.id=NEW.executor_id AND t.retired_at IS NULL) THEN
  RAISE EXCEPTION 'inactive tedi executor' USING ERRCODE='23514';
 END IF;
 IF NEW.executor_type='external_agent' AND NOT EXISTS(SELECT 1 FROM external_agent_sessions s JOIN external_agent_principals p ON p.organization_id=s.organization_id AND p.id=s.principal_id WHERE s.organization_id=NEW.org_id AND s.principal_id=NEW.executor_id AND s.id=NEW.executor_session_id AND s.external_session_key=NEW.external_session_key AND s.status='active' AND p.status='active') THEN
  RAISE EXCEPTION 'inactive external executor session' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements_text((SELECT wi.required_capabilities FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)) required WHERE NOT EXISTS(SELECT 1 FROM org_capabilities c JOIN capability_links l ON l.organization_id=c.organization_id AND l.capability_id=c.id WHERE c.organization_id=NEW.org_id AND c.status='active' AND (lower(replace(replace(replace(replace(c.id,'_','-'),'.','-'),':','-'),' ','-'))=lower(replace(replace(replace(replace(required.value,'_','-'),'.','-'),':','-'),' ','-')) OR lower(replace(replace(replace(replace(c.slug,'_','-'),'.','-'),':','-'),' ','-'))=lower(replace(replace(replace(replace(required.value,'_','-'),'.','-'),':','-'),' ','-'))) AND l.entity_kind=NEW.executor_type AND l.entity_id=NEW.executor_id)) THEN
  RAISE EXCEPTION 'attempt capability revoked' USING ERRCODE='23514';
 END IF;
 IF NOT (EXISTS (SELECT 1 FROM work_items child
  JOIN work_items parent ON parent.org_id=child.org_id AND parent.id=child.parent_work_item_id
  JOIN work_attempts parent_attempt ON parent_attempt.org_id=parent.org_id AND parent_attempt.work_item_id=parent.id AND parent_attempt.id=child.metadata #>> '{childDelegation,parentAttemptId}'
  JOIN work_admissions parent_admission ON parent_admission.id=parent_attempt.admission_id AND parent_admission.org_id=parent.org_id AND parent_admission.work_item_id=parent.id AND parent_admission.decision='admitted' AND parent_admission.admission_spec_revision=parent.admission_spec_revision
  JOIN organizations org ON org.id=child.org_id
  WHERE child.org_id=NEW.org_id AND child.id=NEW.work_item_id AND parent.disposition IN ('accepted','completed')
  AND child.metadata #>> '{childDelegation,parentRevision}'=parent.admission_spec_revision
  AND child.metadata #>> '{childDelegation,approvalMode}'='auto'
  AND coalesce(org.metadata #>> '{workDelegation,approvalMode}','auto')='auto'
  AND child.risk_level=parent.risk_level
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(child.required_capabilities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(parent.required_capabilities) p))
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(parent.required_authorities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(child.required_authorities) p))
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(child.required_authorities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(parent.required_authorities) p))
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(parent.required_capabilities) c WHERE c.value NOT IN (SELECT p.value FROM jsonb_array_elements_text(child.required_capabilities) p))
 )) AND EXISTS(SELECT 1 FROM (SELECT value AS authority FROM jsonb_array_elements_text((SELECT wi.required_authorities FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)) UNION ALL SELECT 'risk:high' WHERE (SELECT wi.risk_level FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)='high' UNION ALL SELECT 'risk:critical' WHERE (SELECT wi.risk_level FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)='critical') required WHERE NOT EXISTS(SELECT 1 FROM work_approval_proposals p JOIN work_approval_decisions d ON d.proposal_id=p.id AND d.decision='approved' AND d.resolved_proposal_version=p.version WHERE p.org_id=NEW.org_id AND p.work_item_id=NEW.work_item_id AND p.work_item_version BETWEEN COALESCE((SELECT (e.payload #>> '{planningApproval,fromVersion}')::bigint FROM work_events e WHERE e.org_id=NEW.org_id AND e.work_item_id=NEW.work_item_id AND e.event_type='work.specification_updated' AND (e.payload #>> '{planningApproval,toVersion}')::bigint=(SELECT wi.version FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id) AND (e.payload #>> '{planningApproval,admissionSpecRevision}')=(SELECT wi.admission_spec_revision FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id) ORDER BY e.sequence DESC LIMIT 1),(SELECT wi.version FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id)) AND (SELECT wi.version FROM work_items wi WHERE wi.org_id=NEW.org_id AND wi.id=NEW.work_item_id) AND p.action='admission' AND p.authority_key=required.authority AND p.status='approved' AND p.expires_at>NEW.started_at)) THEN
  RAISE EXCEPTION 'attempt approval expired or revoked' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_resource_requirements req WHERE req.org_id=NEW.org_id AND req.work_item_id=NEW.work_item_id AND NOT EXISTS(SELECT 1 FROM work_resource_reservations r JOIN work_resource_pools pool ON pool.org_id=r.org_id AND pool.id=r.pool_id WHERE r.org_id=NEW.org_id AND r.work_item_id=NEW.work_item_id AND r.admission_id=NEW.admission_id AND r.resource_key=req.resource_key AND r.quantity=req.quantity AND r.state='active' AND r.expires_at=NEW.expires_at AND pool.resource_key=req.resource_key AND pool.version=r.pool_version AND pool.enabled)) THEN
  RAISE EXCEPTION 'attempt resource reservation missing or pool revoked' USING ERRCODE='23514';
 END IF;
 IF EXISTS(SELECT 1 FROM work_budget_envelopes envelope JOIN work_items wi ON wi.org_id=envelope.org_id AND wi.id=NEW.work_item_id WHERE envelope.org_id=NEW.org_id AND envelope.enabled AND envelope.currency<>'credits' AND (envelope.scope_type='organization' AND envelope.scope_id=NEW.org_id OR envelope.scope_type='work_item' AND envelope.scope_id IN (WITH RECURSIVE ancestors(id,parent_id,metadata) AS (
  SELECT id,parent_work_item_id,metadata FROM work_items WHERE org_id=NEW.org_id AND id=NEW.work_item_id
  UNION SELECT parent.id,parent.parent_work_item_id,parent.metadata FROM work_items parent JOIN ancestors child ON parent.id=child.parent_id
  WHERE parent.org_id=NEW.org_id AND jsonb_typeof(child.metadata #> '{childDelegation,parentAttemptId}')='string'
 ) SELECT id FROM ancestors) OR envelope.scope_type='project' AND envelope.scope_id=wi.project_id OR envelope.scope_type='case' AND EXISTS(SELECT 1 FROM work_case_items ci WHERE ci.org_id=NEW.org_id AND ci.work_item_id=NEW.work_item_id AND ci.case_id=envelope.scope_id)) AND NOT EXISTS(SELECT 1 FROM work_budget_reservations r WHERE r.org_id=NEW.org_id AND r.work_item_id=NEW.work_item_id AND r.admission_id=NEW.admission_id AND r.envelope_id=envelope.id AND r.envelope_version=envelope.version AND r.amount_micros=envelope.reservation_micros AND r.state='active' AND r.expires_at=NEW.expires_at)) THEN
  RAISE EXCEPTION 'attempt budget reservation missing' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
