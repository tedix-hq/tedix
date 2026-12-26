-- Usage worked out each run's cost from its outcome metadata, several KB out
-- of line, up to six times per run on every open: 1.5 to 4 s for a week of
-- runs. The outcome row now keeps those costs. A trigger sets them when a run
-- settles and when a later receipt or expiry price changes its metadata.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "work_attempt_outcomes" ADD COLUMN "reported_cost_micros" double precision;
ALTER TABLE "work_attempt_outcomes" ADD COLUMN "observed_cost_micros" double precision;
ALTER TABLE "work_attempt_outcomes" ADD COLUMN "expected_cost_usd" numeric;
ALTER TABLE "work_attempt_outcomes" ADD COLUMN "cost_basis" text;
ALTER TABLE "work_attempt_outcomes" ADD COLUMN "provider_key" text;
CREATE FUNCTION work_attempt_outcome_costs(
 m jsonb, outcome text, tool text, cost_micros bigint, estimated_cost_usd double precision, tokens_in bigint,
 OUT reported_cost_micros double precision, OUT observed_cost_micros double precision,
 OUT expected_cost_usd numeric, OUT cost_basis text, OUT provider_key text)
LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
DECLARE
 recovered jsonb := m -> 'recoveredRunnerMetrics';
 -- A recovered receipt replaces the run's own sample as a unit.
 metrics jsonb := coalesce(recovered, m);
 versions jsonb := metrics -> 'rateVersionIds';
 committed bigint := CASE WHEN recovered IS NULL THEN cost_micros END;
 trusted boolean;
BEGIN
 cost_basis := metrics ->> 'costBasis';
 provider_key := m #>> '{routing,providerKey}';
 expected_cost_usd := CASE WHEN jsonb_typeof(m -> 'expectedCostUsd') = 'number' THEN (m ->> 'expectedCostUsd')::numeric END;
 -- T3 turns can span requests. Before pricing v2 checked request boundaries,
 -- only base rates were safe across splits. Rate versions never change once
 -- published, so the original ones decide this for good.
 trusted := CASE
  WHEN cost_basis = 'unknown' THEN false
  WHEN (tool = 't3' OR metrics ->> 'harness' = 't3')
   AND cost_basis IS DISTINCT FROM 'subscription_share'
   AND metrics -> 'pricingVersion' IS DISTINCT FROM '2'::jsonb
   AND (estimated_cost_usd IS NOT NULL OR tokens_in > 0
    OR metrics ->> 'actualCostMicros' IS NOT NULL OR metrics ->> 'usage' IS NOT NULL)
  THEN CASE WHEN jsonb_typeof(versions) = 'array' THEN coalesce((
   SELECT bool_and(coalesce(rate.input_token_min = 0, false))
   FROM jsonb_array_elements_text(versions) AS receipt(version_id)
   LEFT JOIN provider_model_rate_versions AS rate ON rate.id = receipt.version_id), false)
  ELSE false END
  ELSE true END;
 -- An expiry sweep commits the budget before the run's estimate is added.
 -- That earlier spend does not depend on the later choice of rate.
 IF outcome = 'expired' AND committed IS NOT NULL AND cost_basis = 'metered_rate'
  AND (m -> 'expiryEstimate' = 'true'::jsonb
   OR (m -> 'costTypeSegments' IS NOT NULL AND m -> 'harness' IS NULL AND m -> 'pricingVersion' IS NULL))
 THEN
  reported_cost_micros := committed;
  observed_cost_micros := committed;
 ELSIF trusted THEN
  reported_cost_micros := coalesce(committed, estimated_cost_usd * 1000000);
  IF cost_basis IN ('metered_rate', 'subscription_share') THEN
   observed_cost_micros := coalesce(
    CASE WHEN jsonb_typeof(metrics -> 'actualCostMicros') = 'number' THEN (metrics ->> 'actualCostMicros')::numeric END,
    committed, round(estimated_cost_usd * 1000000));
  END IF;
 END IF;
END;
$$;
CREATE FUNCTION set_work_attempt_outcome_costs() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 SELECT cost.reported_cost_micros, cost.observed_cost_micros, cost.expected_cost_usd, cost.cost_basis, cost.provider_key
 INTO NEW.reported_cost_micros, NEW.observed_cost_micros, NEW.expected_cost_usd, NEW.cost_basis, NEW.provider_key
 FROM work_attempt_outcome_costs(NEW.metadata, NEW.outcome, NEW.tool, NEW.cost_micros, NEW.estimated_cost_usd, NEW.tokens_in) AS cost;
 RETURN NEW;
END;
$$;
CREATE TRIGGER work_attempt_outcomes_costs
BEFORE INSERT OR UPDATE OF metadata, outcome, tool, cost_micros, estimated_cost_usd, tokens_in ON work_attempt_outcomes
FOR EACH ROW EXECUTE FUNCTION set_work_attempt_outcome_costs();
COMMIT;
