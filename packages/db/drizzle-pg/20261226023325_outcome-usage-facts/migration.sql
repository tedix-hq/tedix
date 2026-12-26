-- The runner usage report also read each run's outcome metadata, several KB
-- out of line, one run at a time: 2 of its 3 s for a week of runs. The usage
-- facts row now keeps the fields the report reads, at the same JSON paths.
BEGIN;
ALTER TABLE "work_attempt_usage_facts" ADD COLUMN "outcome" jsonb;
CREATE FUNCTION work_attempt_outcome_facts(m jsonb, tool text, model text, tokens_in bigint, tokens_out bigint, estimated_cost_usd double precision) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT jsonb_build_object(
  'tool', tool,
  'model', model,
  'tokensIn', tokens_in,
  'tokensOut', tokens_out,
  'estimatedCostUsd', estimated_cost_usd,
  -- Keep each value as it is stored; a missing key stays missing.
  'metadata', coalesce((
   SELECT jsonb_object_agg(field.key, field.value)
   FROM jsonb_each(CASE WHEN jsonb_typeof(m) = 'object' THEN m END) AS field
   WHERE field.key IN ('recoveredRunnerMetrics', 'costTypeSegments', 'costBasis', 'costReason', 'harness', 'usage', 'cachedTokens', 'subscription', 'planUsageAtStart', 'rateVersionIds', 'pricingVersion', 'actualCostMicros')
  ), '{}'::jsonb));
$$;
CREATE FUNCTION set_work_attempt_outcome_facts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 -- An Attempt without a facts row is read from its outcome instead.
 UPDATE work_attempt_usage_facts AS f
 SET outcome = kept.outcome
 FROM (SELECT work_attempt_outcome_facts(NEW.metadata, NEW.tool, NEW.model, NEW.tokens_in, NEW.tokens_out, NEW.estimated_cost_usd) AS outcome) AS kept
 WHERE f.attempt_id = NEW.attempt_id
  AND f.outcome IS DISTINCT FROM kept.outcome;
 RETURN NULL;
END;
$$;
CREATE TRIGGER work_attempt_outcomes_usage_facts
AFTER INSERT OR UPDATE OF metadata, tool, model, tokens_in, tokens_out, estimated_cost_usd ON work_attempt_outcomes
FOR EACH ROW EXECUTE FUNCTION set_work_attempt_outcome_facts();
COMMIT;
