-- The agent scorecard's 30-day history read unpacked each Attempt's ~13 KB
-- out-of-line metadata for its runner metrics and settlement, 5 s of a
-- request the MCP gateway cuts off at 15 s. The facts row now also keeps the
-- settlement, so that read never touches the metadata.
BEGIN;
CREATE OR REPLACE FUNCTION work_attempt_usage_facts(m jsonb) RETURNS jsonb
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
  'agentTurnStarted', m -> 'agentTurnStarted',
  'settlement', m -> 'settlement');
END;
$$;
-- Writes wait from here to COMMIT, so no settlement lands between the
-- backfill and the triggers. Reads continue.
LOCK TABLE work_attempts IN SHARE ROW EXCLUSIVE MODE;
-- The scorecard reads 30 days of Attempts. Older facts rows keep no
-- settlement, which no report reads for them.
UPDATE work_attempt_usage_facts AS f
SET facts = work_attempt_usage_facts(a.metadata)
FROM work_attempts AS a
WHERE a.id = f.attempt_id
 AND a.started_at >= to_char((now() - interval '40 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
COMMIT;
