-- Attempts admitted before 20 Aug 2026 had their external_session_key
-- grandfathered from executor_session_id (a Tedix session id, no harness
-- prefix). Give each one its session's host key, so every Attempt carries
-- `<harness>:<host session id>` and readers match one key form. Sessions
-- whose own key has no prefix get their harness as prefix first, unless that
-- key is already taken. Postgres had 1,936 such settled Attempts and 6 such
-- sessions on 17 Dec 2026 23:30 UTC; none is active.
UPDATE `external_agent_sessions`
SET `external_session_key` = `harness` || ':' || `external_session_key`
WHERE instr(`external_session_key`, ':') = 0
	AND NOT EXISTS (
		SELECT 1 FROM `external_agent_sessions` AS `other`
		WHERE `other`.`organization_id` = `external_agent_sessions`.`organization_id`
			AND `other`.`harness` = `external_agent_sessions`.`harness`
			AND `other`.`external_session_key` = `external_agent_sessions`.`harness` || ':' || `external_agent_sessions`.`external_session_key`
	);
--> statement-breakpoint
-- The attempt update guard refuses any change to the session key or to a
-- settled attempt, so lift it for this one statement and restore its exact
-- definition after it, as 20261212083800 did.
DROP TRIGGER `work_attempt_admission_update_guard`;
--> statement-breakpoint
UPDATE `work_attempts`
SET `external_session_key` = (
	SELECT `s`.`external_session_key` FROM `external_agent_sessions` AS `s`
	WHERE `s`.`organization_id` = `work_attempts`.`org_id`
		AND `s`.`id` = `work_attempts`.`executor_session_id`
)
WHERE `executor_type` = 'external_agent'
	AND instr(`external_session_key`, ':') = 0
	AND EXISTS (
		SELECT 1 FROM `external_agent_sessions` AS `s`
		WHERE `s`.`organization_id` = `work_attempts`.`org_id`
			AND `s`.`id` = `work_attempts`.`executor_session_id`
			AND instr(`s`.`external_session_key`, ':') > 0
	);
--> statement-breakpoint
CREATE TRIGGER `work_attempt_admission_update_guard` BEFORE UPDATE ON `work_attempts`
BEGIN
	SELECT RAISE(ABORT,'attempt fence or terminal state is immutable') WHERE NEW.`admission_id` IS NOT OLD.`admission_id` OR NEW.`org_id`<>OLD.`org_id` OR NEW.`work_item_id`<>OLD.`work_item_id` OR NEW.`executor_type`<>OLD.`executor_type` OR NEW.`executor_id`<>OLD.`executor_id` OR NEW.`executor_session_id` IS NOT OLD.`executor_session_id` OR NEW.`external_session_key` IS NOT OLD.`external_session_key` OR NEW.`version`<>OLD.`version`+1 OR OLD.`runtime_state` NOT IN ('queued','running','waiting','retrying');
	SELECT RAISE(ABORT,'active attempt requires bounded expiry') WHERE NEW.`runtime_state` IN ('queued','running','waiting','retrying') AND NEW.`expires_at` IS NULL;
	SELECT RAISE(ABORT,'inactive tedi executor') WHERE NEW.`runtime_state` IN ('queued','running','waiting','retrying') AND NEW.`executor_type`='tedi' AND NOT EXISTS(SELECT 1 FROM `tedis` t WHERE t.`organization_id`=NEW.`org_id` AND t.`id`=NEW.`executor_id` AND t.`retired_at` IS NULL);
	SELECT RAISE(ABORT,'inactive external executor session') WHERE NEW.`runtime_state` IN ('queued','running','waiting','retrying') AND NEW.`executor_type`='external_agent' AND NOT EXISTS(SELECT 1 FROM `external_agent_sessions` s JOIN `external_agent_principals` p ON p.`organization_id`=s.`organization_id` AND p.`id`=s.`principal_id` WHERE s.`organization_id`=NEW.`org_id` AND s.`principal_id`=NEW.`executor_id` AND s.`id`=NEW.`executor_session_id` AND s.`external_session_key`=NEW.`external_session_key` AND s.`status`='active' AND p.`status`='active');
END;
