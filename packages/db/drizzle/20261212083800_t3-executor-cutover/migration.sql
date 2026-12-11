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
SET metadata = replace(replace(replace(metadata,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')
WHERE metadata LIKE '%"thread-host%';
--> statement-breakpoint
-- Attempt routing and runner telemetry: runner usage groups by the harness
-- recorded here. The attempt update guard refuses any change to a settled
-- attempt, so lift it for this one statement and restore its exact
-- definition after it, as 20261122133543 did. The statement changes only
-- metadata: no fence, identity, version or settlement field.
DROP TRIGGER `work_attempt_admission_update_guard`;
--> statement-breakpoint
UPDATE work_attempts
SET metadata = replace(replace(replace(metadata,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')
WHERE metadata LIKE '%"thread-host%';
--> statement-breakpoint
CREATE TRIGGER `work_attempt_admission_update_guard` BEFORE UPDATE ON `work_attempts`
BEGIN
	SELECT RAISE(ABORT,'attempt fence or terminal state is immutable') WHERE NEW.`admission_id` IS NOT OLD.`admission_id` OR NEW.`org_id`<>OLD.`org_id` OR NEW.`work_item_id`<>OLD.`work_item_id` OR NEW.`executor_type`<>OLD.`executor_type` OR NEW.`executor_id`<>OLD.`executor_id` OR NEW.`executor_session_id` IS NOT OLD.`executor_session_id` OR NEW.`external_session_key` IS NOT OLD.`external_session_key` OR NEW.`version`<>OLD.`version`+1 OR OLD.`runtime_state` NOT IN ('queued','running','waiting','retrying');
	SELECT RAISE(ABORT,'active attempt requires bounded expiry') WHERE NEW.`runtime_state` IN ('queued','running','waiting','retrying') AND NEW.`expires_at` IS NULL;
	SELECT RAISE(ABORT,'inactive tedi executor') WHERE NEW.`runtime_state` IN ('queued','running','waiting','retrying') AND NEW.`executor_type`='tedi' AND NOT EXISTS(SELECT 1 FROM `tedis` t WHERE t.`organization_id`=NEW.`org_id` AND t.`id`=NEW.`executor_id` AND t.`retired_at` IS NULL);
	SELECT RAISE(ABORT,'inactive external executor session') WHERE NEW.`runtime_state` IN ('queued','running','waiting','retrying') AND NEW.`executor_type`='external_agent' AND NOT EXISTS(SELECT 1 FROM `external_agent_sessions` s JOIN `external_agent_principals` p ON p.`organization_id`=s.`organization_id` AND p.`id`=s.`principal_id` WHERE s.`organization_id`=NEW.`org_id` AND s.`principal_id`=NEW.`executor_id` AND s.`id`=NEW.`executor_session_id` AND s.`external_session_key`=NEW.`external_session_key` AND s.`status`='active' AND p.`status`='active');
END;
--> statement-breakpoint
-- Settled Attempt outcomes, so earlier and later T3 runs group together.
UPDATE work_attempt_outcomes
SET tool = 't3'
WHERE tool = 'thread-host';
--> statement-breakpoint
UPDATE work_attempt_outcomes
SET metadata = replace(replace(replace(metadata,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')
WHERE metadata LIKE '%"thread-host%';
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
SET patch = replace(replace(replace(patch,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')
WHERE patch LIKE '%"thread-host%';
--> statement-breakpoint
-- Recorded routing choices, which routing statistics count per runner.
UPDATE routing_decisions
SET executor = CASE WHEN executor = 'thread-host' THEN 't3' ELSE executor END,
    offered = replace(replace(replace(offered,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/'),
    detail = replace(replace(replace(detail,
      '"thread-host"', '"t3"'),
      '"thread-host.', '"t3.'),
      '"thread-host/', '"t3/')
WHERE executor = 'thread-host'
   OR offered LIKE '%"thread-host%'
   OR detail LIKE '%"thread-host%';
