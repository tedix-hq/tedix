-- Finish renaming the T3 executor from "thread-host" to "t3" (Work f850a10c, efd736df).
-- Every installed runner reads both names since 7dec982810; this release
-- stores and accepts only "t3".
--
-- Executor names appear as the exact JSON string "thread-host", a routing key
-- "thread-host.<hash>" or a quota key "thread-host/<provider>". Identities that
-- merely start with the old name are left as they are: session keys
-- ("thread-host:<id>"), external agent IDs ("thread-host-local-..."), principal
-- IDs, Attempt executor IDs and dispatcher lane keys. The Work event log and
-- Attempt transcripts stay as recorded. No cost, token or count changes.
--
-- Work assigned to T3 runners.
UPDATE work_items
SET executor_id = 't3'
WHERE executor_type = 'external_agent'
  AND executor_id = 'thread-host';
--> statement-breakpoint
-- Model pins, lane execution policies and routing picks on Work.
UPDATE work_items
SET metadata = replace(replace(replace(metadata::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb,
    metadata_executor = CASE WHEN metadata_executor = 'thread-host' THEN 't3' ELSE metadata_executor END
WHERE metadata::text LIKE '%"thread-host%';
--> statement-breakpoint
-- Attempt routing and runner telemetry: runner usage groups by the harness
-- recorded here. The attempt update guard refuses any change to a settled
-- attempt, so lift it for this one statement. The statement changes only
-- metadata: no fence, identity, version or settlement field.
ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_update_guard;
--> statement-breakpoint
UPDATE work_attempts
SET metadata = replace(replace(replace(metadata::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb
WHERE metadata::text LIKE '%"thread-host%';
--> statement-breakpoint
ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_update_guard;
--> statement-breakpoint
-- Settled Attempt outcomes, so earlier and later T3 runs group together.
UPDATE work_attempt_outcomes
SET tool = 't3'
WHERE tool = 'thread-host';
--> statement-breakpoint
UPDATE work_attempt_outcomes
SET metadata = replace(replace(replace(metadata::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb
WHERE metadata::text LIKE '%"thread-host%';
--> statement-breakpoint
-- A lane's last health report under the old name moves to the new name.
-- Where the same reporter has since reported that lane as "t3", the older
-- report stays as recorded: it is stale, and nothing reads its executor name.
UPDATE dispatcher_health_reports
SET executor = 't3'
WHERE executor = 'thread-host'
  AND NOT EXISTS (
    SELECT 1 FROM dispatcher_health_reports AS renamed
    WHERE renamed.org_id = dispatcher_health_reports.org_id
      AND renamed.reporter_id = dispatcher_health_reports.reporter_id
      AND renamed.lane = dispatcher_health_reports.lane
      AND renamed.executor = 't3'
  );
--> statement-breakpoint
-- Owner routing choices name the runner, its routes and quota keys.
UPDATE routing_profiles
SET patch = replace(replace(replace(patch::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb
WHERE patch::text LIKE '%"thread-host%';
--> statement-breakpoint
-- Recorded routing choices, which routing statistics count per runner.
UPDATE routing_decisions
SET executor = CASE WHEN executor = 'thread-host' THEN 't3' ELSE executor END,
    offered = replace(replace(replace(offered::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb,
    detail = replace(replace(replace(detail::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb
WHERE executor = 'thread-host'
   OR offered::text LIKE '%"thread-host%'
   OR detail::text LIKE '%"thread-host%';
--> statement-breakpoint
-- Every runner policy revision, so a rollback cannot bring the old name back.
-- Revision numbers stay, so editors holding the current revision can save.
UPDATE runner_policy_revisions
SET policy = replace(replace(replace(policy::text,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')::jsonb
WHERE policy::text LIKE '%"thread-host%';
