-- Attempts admitted before 20 Aug 2026 had their external_session_key
-- grandfathered from executor_session_id (a Tedix session id, no harness
-- prefix). Give each one its session's host key, so every Attempt carries
-- `<harness>:<host session id>` and readers match one key form. Sessions
-- whose own key has no prefix get their harness as prefix first, unless that
-- key is already taken. Postgres had 1,936 such settled Attempts and 6 such
-- sessions on 17 Dec 2026 23:30 UTC; none is active.
UPDATE external_agent_sessions
SET external_session_key = harness || ':' || external_session_key
WHERE position(':' in external_session_key) = 0
	AND NOT EXISTS (
		SELECT 1 FROM external_agent_sessions other
		WHERE other.organization_id = external_agent_sessions.organization_id
			AND other.harness = external_agent_sessions.harness
			AND other.external_session_key = external_agent_sessions.harness || ':' || external_agent_sessions.external_session_key
	);
--> statement-breakpoint
-- The attempt update guard refuses any change to the session key or to a
-- settled attempt, so lift it for this one statement.
ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_update_guard;
--> statement-breakpoint
UPDATE work_attempts
SET external_session_key = s.external_session_key
FROM external_agent_sessions s
WHERE s.organization_id = work_attempts.org_id
	AND s.id = work_attempts.executor_session_id
	AND work_attempts.executor_type = 'external_agent'
	AND position(':' in work_attempts.external_session_key) = 0
	AND position(':' in s.external_session_key) > 0;
--> statement-breakpoint
ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_update_guard;
