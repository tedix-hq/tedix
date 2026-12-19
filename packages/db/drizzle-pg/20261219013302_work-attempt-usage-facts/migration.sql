-- The runner usage report read ~13 KB of out-of-line metadata per Attempt for
-- a month of Attempts on every request. Each Attempt now keeps the fields the
-- report reads, at the same JSON paths, in a narrow row its triggers maintain.
BEGIN;
CREATE TABLE "work_attempt_usage_facts" (
	"attempt_id" text PRIMARY KEY,
	"facts" jsonb NOT NULL
);
CREATE FUNCTION work_attempt_usage_facts(m jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
 -- Each read of m unpacks the whole document; read each subtree once.
 metrics jsonb := m -> 'runnerMetrics';
 routing jsonb := m -> 'routing';
 telemetry jsonb := m -> 'runnerTelemetry';
BEGIN
 RETURN jsonb_build_object(
  'runnerMetrics', jsonb_build_object(
   'harness', metrics -> 'harness',
   'tool', metrics -> 'tool',
   'modelId', metrics -> 'modelId',
   'costBasis', metrics -> 'costBasis',
   'costReason', metrics -> 'costReason',
   'estimatedCostUsd', metrics -> 'estimatedCostUsd',
   'usage', jsonb_build_object(
    'input', metrics #> '{usage,input}',
    'output', metrics #> '{usage,output}',
    'cached', metrics #> '{usage,cached}'),
   'tokensIn', metrics -> 'tokensIn',
   'tokensOut', metrics -> 'tokensOut',
   'cachedTokens', metrics -> 'cachedTokens',
   'subscription', metrics -> 'subscription',
   'planUsageAtStart', metrics -> 'planUsageAtStart'),
  'routing', jsonb_build_object(
   'executor', routing -> 'executor',
   'modelProvider', routing -> 'modelProvider',
   'model', routing -> 'model',
   'configuredModel', routing -> 'configuredModel'),
  'runnerTelemetry', jsonb_build_object(
   'executor', telemetry -> 'executor',
   'provider', telemetry -> 'provider',
   'model', telemetry -> 'model',
   'finishedAt', telemetry -> 'finishedAt'),
  'runnerCostBasis', m -> 'runnerCostBasis',
  'agentHarness', m -> 'agentHarness',
  'agentTurnStarted', m -> 'agentTurnStarted');
END;
$$;
CREATE FUNCTION set_work_attempt_usage_facts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO work_attempt_usage_facts (attempt_id, facts)
 VALUES (NEW.id, work_attempt_usage_facts(NEW.metadata))
 ON CONFLICT (attempt_id) DO UPDATE SET facts = EXCLUDED.facts
 WHERE work_attempt_usage_facts.facts IS DISTINCT FROM EXCLUDED.facts;
 RETURN NULL;
END;
$$;
-- Writes wait from here to COMMIT, so no metadata change lands between the
-- backfill and the triggers. Reads continue.
LOCK TABLE work_attempts IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE "work_attempt_usage_facts" ADD CONSTRAINT "work_attempt_usage_facts_attempt_id_work_attempts_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "work_attempts"("id") ON DELETE CASCADE;
CREATE TRIGGER work_attempts_usage_facts_insert
AFTER INSERT ON work_attempts
FOR EACH ROW EXECUTE FUNCTION set_work_attempt_usage_facts();
CREATE TRIGGER work_attempts_usage_facts_update
AFTER UPDATE OF metadata ON work_attempts
FOR EACH ROW EXECUTE FUNCTION set_work_attempt_usage_facts();
-- A 30-day report reads 31 more days of plan quota history. Older Attempts
-- fall back to their metadata.
INSERT INTO work_attempt_usage_facts (attempt_id, facts)
SELECT id, work_attempt_usage_facts(metadata)
FROM work_attempts
WHERE finished_at IS NULL
 OR finished_at >= to_char((now() - interval '70 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

COMMIT;
