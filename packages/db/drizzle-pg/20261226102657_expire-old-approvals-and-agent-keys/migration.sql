-- tedix: destructive-reviewed Work-Item: 8cc9c8b7-267a-40e8-ad8c-570053ad172e
-- Owner-approved on 26 Dec 2026 after the affected rows were listed by name.
-- The file runs in one transaction: a lock that is not granted within five
-- seconds stops it and nothing changes.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- 1. Approvals stored before tool approvals carried a dispatch hash and
-- commit approvals a change fingerprint. All were already past their expiry,
-- so none could be used; they are closed as expired.
UPDATE tedi_approval_requests
SET status = 'expired',
	resolution = 'Expired: stored in a format that is no longer accepted.'
WHERE status IN ('pending', 'approved') AND (
	(action_type = 'mcp.tool_call' AND consumed_at IS NULL
		AND coalesce(jsonb_typeof(payload -> 'target'), 'null') <> 'null'
		AND coalesce(jsonb_typeof(payload #> '{target,dispatchHash}'), 'null') = 'null')
	OR (payload ->> 'kind' = 'repo_commit_write'
		AND coalesce(jsonb_typeof(payload -> 'changeFingerprint'), 'null') = 'null'));--> statement-breakpoint
-- 2. Agent sign-ins bound to a plain API key, a kind that can no longer be
-- created. This is what disabling one does: the bound key and any MCP
-- credentials are revoked, open sessions end, issuance leases go, and the
-- principal is suspended.
UPDATE api_keys AS k
SET status = 'revoked',
	revoked_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	revoke_reason = 'Agent sign-in kind retired',
	updated_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	previous_key_hash = NULL,
	previous_key_expires_at = NULL
FROM external_agent_principals AS p
WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'
	AND k.organization_id = p.organization_id AND k.id = p.credential_binding_id
	AND k.revoked_at IS NULL;--> statement-breakpoint
UPDATE external_agent_mcp_credentials AS c
SET status = 'revoked',
	revoked_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM external_agent_principals AS p
WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'
	AND c.organization_id = p.organization_id AND c.principal_id = p.id
	AND c.status = 'active';--> statement-breakpoint
DELETE FROM external_agent_mcp_issuance_leases AS l
USING external_agent_principals AS p
WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'
	AND l.organization_id = p.organization_id AND l.principal_id = p.id;--> statement-breakpoint
UPDATE external_agent_sessions AS s
SET status = 'ended',
	ended_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM external_agent_principals AS p
WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'
	AND s.organization_id = p.organization_id AND s.principal_id = p.id
	AND s.status = 'active';--> statement-breakpoint
UPDATE external_agent_principals
SET status = 'suspended',
	updated_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	metadata = metadata || jsonb_build_object('disableReason', 'Agent sign-in kind retired')
WHERE credential_binding_type = 'api_key' AND status = 'active';--> statement-breakpoint
-- 3. Stored access keys of retired tedis. Retiring a tedi never removed them.
DELETE FROM tedi_secrets AS k
USING tedis AS t
WHERE t.id = k.tedi_id AND t.retired_at IS NOT NULL
	AND k.name IN ('DESCOPE_ACCESS_KEY', 'DESCOPE_ACCESS_KEY_ID');
