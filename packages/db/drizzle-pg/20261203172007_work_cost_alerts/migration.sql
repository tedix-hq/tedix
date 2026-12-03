CREATE OR REPLACE FUNCTION work_budget_envelope_update_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM organizations WHERE id=NEW.org_id FOR NO KEY UPDATE;
 IF NEW.id<>OLD.id OR NEW.org_id<>OLD.org_id OR NEW.scope_type<>OLD.scope_type OR NEW.scope_id<>OLD.scope_id OR NEW.currency<>OLD.currency OR NEW.version<>OLD.version+1 THEN
  RAISE EXCEPTION 'budget envelope scope/version is immutable' USING ERRCODE='23514';
 END IF;
 IF NEW.mode='stop' AND NEW.limit_micros < (
  SELECT COALESCE(SUM(COALESCE(r.consumed_micros,r.amount_micros)),0) FROM work_budget_reservations r WHERE r.org_id=OLD.org_id AND r.envelope_id=OLD.id AND r.state='consumed'
 ) + (
  SELECT COALESCE(SUM(r.amount_micros),0) FROM work_budget_reservations r WHERE r.org_id=OLD.org_id AND r.envelope_id=OLD.id AND r.state='active' AND pg_input_is_valid(r.expires_at,'timestamp with time zone') AND r.expires_at::timestamptz>now()
 ) THEN
  RAISE EXCEPTION 'budget below commitments' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_budget_reservation_insert_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM organizations WHERE id=NEW.org_id FOR NO KEY UPDATE;
 IF NEW.state<>'active' OR NEW.version<>1 OR NEW.settled_at IS NOT NULL OR NEW.consumed_micros IS NOT NULL THEN
  RAISE EXCEPTION 'invalid budget reservation initial state' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(
  SELECT 1 FROM work_admissions a JOIN work_items wi ON wi.org_id=a.org_id AND wi.id=a.work_item_id JOIN work_budget_envelopes envelope ON envelope.org_id=a.org_id AND envelope.id=NEW.envelope_id
  WHERE a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.id=NEW.admission_id AND a.decision='admitted' AND a.expires_at>NEW.reserved_at AND envelope.version=NEW.envelope_version AND envelope.enabled AND envelope.reservation_micros=NEW.amount_micros AND (
   envelope.scope_type='organization' AND envelope.scope_id=a.org_id OR envelope.scope_type='work_item' AND envelope.scope_id IN (WITH RECURSIVE ancestors(id,parent_id,metadata) AS (
    SELECT id,parent_work_item_id,metadata FROM work_items WHERE org_id=NEW.org_id AND id=NEW.work_item_id
    UNION SELECT parent.id,parent.parent_work_item_id,parent.metadata FROM work_items parent JOIN ancestors child ON parent.id=child.parent_id
    WHERE parent.org_id=NEW.org_id AND jsonb_typeof(child.metadata #> '{childDelegation,parentAttemptId}')='string'
   ) SELECT id FROM ancestors) OR envelope.scope_type='project' AND envelope.scope_id=wi.project_id OR envelope.scope_type='case' AND EXISTS(SELECT 1 FROM work_case_items ci WHERE ci.org_id=a.org_id AND ci.work_item_id=a.work_item_id AND ci.case_id=envelope.scope_id)
  )
 ) THEN
  RAISE EXCEPTION 'budget reservation does not match admission envelope' USING ERRCODE='23514';
 END IF;
 IF NEW.amount_micros+
  (SELECT COALESCE(SUM(COALESCE(r.consumed_micros,r.amount_micros)),0) FROM work_budget_reservations r WHERE r.org_id=NEW.org_id AND r.envelope_id=NEW.envelope_id AND r.state='consumed')+
  (SELECT COALESCE(SUM(r.amount_micros),0) FROM work_budget_reservations r WHERE r.org_id=NEW.org_id AND r.envelope_id=NEW.envelope_id AND r.state='active' AND r.expires_at>NEW.reserved_at)
  > (SELECT envelope.limit_micros FROM work_budget_envelopes envelope WHERE envelope.org_id=NEW.org_id AND envelope.id=NEW.envelope_id AND envelope.mode='stop') THEN
  RAISE EXCEPTION 'budget exhausted' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_budget_reservation_update_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM organizations WHERE id=NEW.org_id FOR NO KEY UPDATE;
 IF NEW.id<>OLD.id OR NEW.org_id<>OLD.org_id OR NEW.admission_id<>OLD.admission_id OR NEW.work_item_id<>OLD.work_item_id OR NEW.envelope_id<>OLD.envelope_id OR NEW.envelope_version<>OLD.envelope_version OR NEW.amount_micros<>OLD.amount_micros OR NEW.version<>OLD.version+1 OR OLD.state<>'active' OR NEW.state NOT IN ('active','released','consumed','expired') THEN
  RAISE EXCEPTION 'invalid budget reservation transition' USING ERRCODE='23514';
 END IF;
 IF NEW.state='consumed' AND (NEW.consumed_micros IS NULL OR NEW.consumed_micros<0 OR (NEW.consumed_micros>NEW.amount_micros AND NOT EXISTS(
  SELECT 1 FROM work_budget_envelopes e WHERE e.org_id=NEW.org_id AND e.id=NEW.envelope_id AND e.mode='alert'
 ))) THEN
  RAISE EXCEPTION 'invalid consumed budget amount' USING ERRCODE='23514';
 END IF;
 IF NEW.state='active' AND NOT EXISTS(SELECT 1 FROM work_attempts a WHERE a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.admission_id=NEW.admission_id AND a.runtime_state IN ('queued','running','waiting','retrying') AND a.expires_at=NEW.expires_at) THEN
  RAISE EXCEPTION 'budget heartbeat lacks active attempt' USING ERRCODE='23514';
 END IF;
 IF NEW.state='released' AND NOT (EXISTS(SELECT 1 FROM work_attempts a WHERE a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.admission_id=NEW.admission_id AND a.runtime_state IN ('finished','failed','cancelled','expired')) OR NOT EXISTS(SELECT 1 FROM work_attempts a WHERE a.org_id=NEW.org_id AND a.admission_id=NEW.admission_id)) THEN
  RAISE EXCEPTION 'budget release lacks settlement or losing start' USING ERRCODE='23514';
 END IF;
 IF NEW.state='consumed' AND NOT EXISTS(SELECT 1 FROM work_attempts a WHERE a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.admission_id=NEW.admission_id AND a.runtime_state IN ('finished','failed','cancelled','expired')) THEN
  RAISE EXCEPTION 'budget consume lacks settlement' USING ERRCODE='23514';
 END IF;
 IF NEW.state='expired' AND NOT EXISTS(SELECT 1 FROM work_attempts a WHERE a.org_id=NEW.org_id AND a.work_item_id=NEW.work_item_id AND a.admission_id=NEW.admission_id AND a.runtime_state='expired') THEN
  RAISE EXCEPTION 'budget expiry lacks timeout' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
UPDATE work_budget_envelopes SET mode='alert', version=version+1 WHERE scope_type='work_item' AND currency='USD' AND mode='stop';
