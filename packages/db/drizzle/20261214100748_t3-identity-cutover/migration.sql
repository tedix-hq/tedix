-- tedix: destructive-reviewed Work-Item: 532a6193-e579-4302-9f6c-600855cf8814
-- Finish migrating T3 runner principals, T3 session harness labels and stale
-- T3 dispatcher health reports from "thread-host" to "t3".
UPDATE external_agent_principals
SET key = CASE
      WHEN key LIKE 'thread-host-%'
       AND NOT EXISTS (
         SELECT 1 FROM external_agent_principals AS renamed
         WHERE renamed.organization_id = external_agent_principals.organization_id
           AND renamed.key = 't3-' || substr(external_agent_principals.key, 13)
       )
      THEN 't3-' || substr(key, 13)
      ELSE key
    END,
    display_name = replace(display_name, 'thread-host', 't3')
WHERE key LIKE 'thread-host-%'
   OR display_name LIKE '%thread-host%';
--> statement-breakpoint
UPDATE external_agent_sessions
SET harness = CASE
      WHEN harness = 'thread-host'
       AND NOT EXISTS (
         SELECT 1 FROM external_agent_sessions AS renamed
         WHERE renamed.organization_id = external_agent_sessions.organization_id
           AND renamed.harness = 't3'
           AND renamed.external_session_key = external_agent_sessions.external_session_key
       )
      THEN 't3'
      ELSE harness
    END,
    model_version = replace(model_version, 'thread-host/', 't3/')
WHERE harness = 'thread-host'
   OR model_version LIKE '%@thread-host/%';
--> statement-breakpoint
UPDATE work_agent_sessions
SET harness = CASE
      WHEN harness = 'thread-host'
       AND NOT EXISTS (
         SELECT 1 FROM work_agent_sessions AS renamed
         WHERE renamed.organization_id = work_agent_sessions.organization_id
           AND renamed.user_id = work_agent_sessions.user_id
           AND renamed.harness = 't3'
           AND renamed.session_key = work_agent_sessions.session_key
       )
      THEN 't3'
      ELSE harness
    END,
    telemetry = CASE
      WHEN telemetry LIKE '%"thread-host"%'
      THEN replace(telemetry, '"thread-host"', '"t3"')
      ELSE telemetry
    END
WHERE harness = 'thread-host'
   OR telemetry LIKE '%"thread-host"%';
--> statement-breakpoint
-- Superseded pre-cutover health reports where the same reporter and lane
-- already reported under executor t3.
DELETE FROM dispatcher_health_reports
WHERE executor = 'thread-host'
  AND EXISTS (
    SELECT 1 FROM dispatcher_health_reports AS renamed
    WHERE renamed.org_id = dispatcher_health_reports.org_id
      AND renamed.reporter_id = dispatcher_health_reports.reporter_id
      AND renamed.lane = dispatcher_health_reports.lane
      AND renamed.executor = 't3'
  );
--> statement-breakpoint
UPDATE dispatcher_health_reports
SET executor = 't3'
WHERE executor = 'thread-host';
--> statement-breakpoint
UPDATE dispatcher_health_reports
SET duty = replace(replace(replace(duty,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')
WHERE duty LIKE '%"thread-host%';
