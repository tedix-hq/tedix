-- The routing outcome summary visited each of ~25,000 settled runs, its
-- Attempt, its Work Item and their events, each on pages of their own: 1 to
-- 90 s every two minutes. This table keeps what the summary reads, one narrow
-- row per run. Triggers write it when a run settles, when a verdict on it
-- arrives and when its Work Item changes owner.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE "work_attempt_routing_facts" (
	"attempt_id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"finished_at" text NOT NULL,
	"work_kind" text NOT NULL,
	"tool" text,
	"model" text,
	"effort" text,
	"provider_key" text,
	"outcome" text NOT NULL,
	"reworked_at" text,
	"refuted_at" text,
	"confirmed_at" text,
	"failure_attribution" text,
	"is_check" boolean NOT NULL,
	"owner_user_id" text,
	"difficulty" text,
	"area" text,
	"size" text,
	"observed_cost_micros" double precision,
	"tokens_in" bigint,
	"tokens_out" bigint,
	"wall_time_ms" bigint
);
CREATE INDEX "idx_work_attempt_routing_facts_org_finished" ON "work_attempt_routing_facts" ("org_id","finished_at");CREATE INDEX "idx_work_attempt_routing_facts_work_item" ON "work_attempt_routing_facts" ("org_id","work_item_id");ALTER TABLE "work_attempt_routing_facts" ADD CONSTRAINT "work_attempt_routing_facts_wWMZnTci26Gc_fkey" FOREIGN KEY ("attempt_id") REFERENCES "work_attempt_outcomes"("attempt_id") ON DELETE CASCADE;
-- Who a failed or rejected Attempt's failure belongs to. The rules are
-- described at AttemptFailureAttribution in packages/db.
CREATE FUNCTION work_attempt_failure_attribution(m jsonb, summary text, outcome text) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
 -- Each read of m unpacks the whole document; read each field once.
 source text := m ->> 'failureSource';
 refused jsonb := m #> '{routing,capacityRefused}';
BEGIN
 RETURN CASE
  WHEN refused = 'true'::jsonb
   OR m ->> 'failureCategory' IN ('credential_exchange', 'provider_quota', 'provider_setup')
   OR m ->> 'failureStep' IN ('preparation', 'attempt_limit') THEN 'dispatch'
  -- Harness and provider errors the runner recorded as the agent's own result.
  -- Each was seen in production; a match is anchored to the recorded reason or
  -- the start of the result, never to the agent's free-form explanation.
  WHEN m ->> 'failureClass' = 'environment'
   OR source IN ('runner', 'tedix')
   OR m ->> 'failureReason' IN ('Failed to execute statement')
   OR strpos(summary, E'\n\nResult:\nThe provider could not start this turn.') > 0
   OR strpos(summary, E'\n\nResult:\nThe model returned the following errors: This model does not support assistant message prefill.') > 0 THEN 'infrastructure'
  -- The runner could not read any result, so nothing shows who failed.
  WHEN strpos(summary, E'\n\nResult:\nNo final message') > 0 THEN 'unknown'
  WHEN source = 'agent' AND coalesce(jsonb_typeof(m -> 'usage'), 'null') = 'null' THEN 'unknown'
  WHEN source = 'agent' OR outcome = 'rejected' THEN 'model'
  ELSE 'unknown' END;
END;
$$;
-- The facts of one settled Attempt, read from their sources.
CREATE FUNCTION build_work_attempt_routing_facts(o work_attempt_outcomes) RETURNS work_attempt_routing_facts
LANGUAGE plpgsql STABLE AS $$
DECLARE
 facts work_attempt_routing_facts;
 labels jsonb := o.metadata -> 'realizedTaskFeatures';
BEGIN
 facts.attempt_id := o.attempt_id;
 facts.org_id := o.org_id;
 facts.work_item_id := o.work_item_id;
 facts.finished_at := o.finished_at;
 facts.work_kind := o.work_kind;
 facts.tool := o.tool;
 facts.model := o.model;
 facts.effort := o.effort;
 facts.provider_key := o.provider_key;
 facts.outcome := o.outcome;
 facts.reworked_at := o.reworked_at;
 facts.observed_cost_micros := o.observed_cost_micros;
 facts.tokens_in := o.tokens_in;
 facts.tokens_out := o.tokens_out;
 facts.wall_time_ms := o.wall_time_ms;
 facts.difficulty := labels ->> 'difficulty';
 facts.area := labels ->> 'area';
 facts.size := labels ->> 'size';
 IF o.outcome = 'landed_unverified' THEN
  -- Seek by Attempt and filter its few events: with the bare type, Postgres
  -- may walk every send-back of the organization instead.
  SELECT least(
   (SELECT min(sent_back.occurred_at) FROM work_events AS sent_back
    WHERE sent_back.attempt_id = o.attempt_id AND sent_back.org_id = o.org_id
     AND sent_back.event_type || '' = 'work.hand_in_sent_back'),
   (SELECT min(failed.occurred_at) FROM work_events AS failed
    WHERE failed.org_id = o.org_id AND failed.work_item_id = o.work_item_id
     AND failed.event_type = 'work.review_failed' AND failed.occurred_at >= o.finished_at))
  INTO facts.refuted_at;
  SELECT min(completed.occurred_at) INTO facts.confirmed_at
  FROM work_events AS completed
  WHERE completed.org_id = o.org_id AND completed.work_item_id = o.work_item_id
   AND completed.event_type = 'work.completed' AND completed.occurred_at >= o.finished_at
   AND completed.payload #>> '{verification,method}' IN ('check', 'review', 'approval');
 END IF;
 IF o.outcome = 'expired' THEN
  facts.failure_attribution := 'infrastructure';
 ELSIF o.outcome IN ('failed', 'rejected') THEN
  -- Without its Attempt, a rejection is still a verdict on the result.
  facts.failure_attribution := coalesce(
   (SELECT work_attempt_failure_attribution(a.metadata, a.summary, a.outcome) FROM work_attempts AS a
    WHERE a.id = o.attempt_id AND a.org_id = o.org_id AND a.work_item_id = o.work_item_id),
   CASE WHEN o.outcome = 'rejected' THEN 'model' ELSE 'unknown' END);
 END IF;
 SELECT i.metadata ->> 'reviewStep' = 'check',
  CASE WHEN i.accountable_owner_type = 'user' THEN coalesce(i.accountable_owner_id, '') END
 INTO facts.is_check, facts.owner_user_id
 FROM work_items AS i WHERE i.org_id = o.org_id AND i.id = o.work_item_id;
 facts.is_check := coalesce(facts.is_check, false);
 RETURN facts;
END;
$$;
CREATE FUNCTION save_work_attempt_routing_facts(o work_attempt_outcomes) RETURNS void
LANGUAGE sql AS $$
 INSERT INTO work_attempt_routing_facts AS f
 SELECT facts.* FROM build_work_attempt_routing_facts(o) AS facts
 ON CONFLICT (attempt_id) DO UPDATE SET
  org_id = EXCLUDED.org_id,
  work_item_id = EXCLUDED.work_item_id,
  finished_at = EXCLUDED.finished_at,
  work_kind = EXCLUDED.work_kind,
  tool = EXCLUDED.tool,
  model = EXCLUDED.model,
  effort = EXCLUDED.effort,
  provider_key = EXCLUDED.provider_key,
  outcome = EXCLUDED.outcome,
  reworked_at = EXCLUDED.reworked_at,
  -- An event that lands while this reads the older ones has written its own.
  refuted_at = least(f.refuted_at, EXCLUDED.refuted_at),
  confirmed_at = least(f.confirmed_at, EXCLUDED.confirmed_at),
  failure_attribution = EXCLUDED.failure_attribution,
  is_check = EXCLUDED.is_check,
  owner_user_id = EXCLUDED.owner_user_id,
  -- Labels are fixed when the run settles. The backfill worked out those of
  -- runs from before the outcome kept them.
  difficulty = coalesce(EXCLUDED.difficulty, f.difficulty),
  area = coalesce(EXCLUDED.area, f.area),
  size = coalesce(EXCLUDED.size, f.size),
  observed_cost_micros = EXCLUDED.observed_cost_micros,
  tokens_in = EXCLUDED.tokens_in,
  tokens_out = EXCLUDED.tokens_out,
  wall_time_ms = EXCLUDED.wall_time_ms;
$$;
CREATE FUNCTION set_work_attempt_routing_facts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM save_work_attempt_routing_facts(NEW);
 RETURN NULL;
END;
$$;
CREATE TRIGGER work_attempt_outcomes_routing_facts
AFTER INSERT OR UPDATE ON work_attempt_outcomes
FOR EACH ROW EXECUTE FUNCTION set_work_attempt_routing_facts();
-- A verdict on a landing arrives after its run settled.
CREATE FUNCTION set_work_attempt_routing_verdict() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.event_type = 'work.hand_in_sent_back' THEN
  UPDATE work_attempt_routing_facts AS f SET refuted_at = NEW.occurred_at
  WHERE f.attempt_id = NEW.attempt_id AND f.org_id = NEW.org_id
   AND f.outcome = 'landed_unverified'
   AND (f.refuted_at IS NULL OR f.refuted_at > NEW.occurred_at);
 ELSIF NEW.event_type = 'work.review_failed' THEN
  UPDATE work_attempt_routing_facts AS f SET refuted_at = NEW.occurred_at
  WHERE f.org_id = NEW.org_id AND f.work_item_id = NEW.work_item_id
   AND f.outcome = 'landed_unverified' AND f.finished_at <= NEW.occurred_at
   AND (f.refuted_at IS NULL OR f.refuted_at > NEW.occurred_at);
 ELSIF NEW.payload #>> '{verification,method}' IN ('check', 'review', 'approval') THEN
  UPDATE work_attempt_routing_facts AS f SET confirmed_at = NEW.occurred_at
  WHERE f.org_id = NEW.org_id AND f.work_item_id = NEW.work_item_id
   AND f.outcome = 'landed_unverified' AND f.finished_at <= NEW.occurred_at
   AND (f.confirmed_at IS NULL OR f.confirmed_at > NEW.occurred_at);
 END IF;
 RETURN NULL;
END;
$$;
CREATE TRIGGER work_events_routing_verdict
AFTER INSERT ON work_events
FOR EACH ROW WHEN (NEW.event_type IN ('work.hand_in_sent_back', 'work.review_failed', 'work.completed'))
EXECUTE FUNCTION set_work_attempt_routing_verdict();
-- An owner or a Check step can change after a run settled. Its Attempt cannot.
CREATE FUNCTION set_work_attempt_routing_item() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 UPDATE work_attempt_routing_facts AS f
 SET is_check = coalesce(NEW.metadata ->> 'reviewStep' = 'check', false),
  owner_user_id = CASE WHEN NEW.accountable_owner_type = 'user' THEN coalesce(NEW.accountable_owner_id, '') END
 WHERE f.org_id = NEW.org_id AND f.work_item_id = NEW.id;
 RETURN NULL;
END;
$$;
CREATE TRIGGER work_items_routing_facts
AFTER UPDATE OF accountable_owner_type, accountable_owner_id, metadata ON work_items
FOR EACH ROW WHEN (
 OLD.accountable_owner_type IS DISTINCT FROM NEW.accountable_owner_type
 OR OLD.accountable_owner_id IS DISTINCT FROM NEW.accountable_owner_id
 OR OLD.metadata ->> 'reviewStep' IS DISTINCT FROM NEW.metadata ->> 'reviewStep')
EXECUTE FUNCTION set_work_attempt_routing_item();
COMMIT;
