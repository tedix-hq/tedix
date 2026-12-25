import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

const BARE_CAPABILITY_SCOPES = sql`('mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills', 'mcp:content', 'mcp:catalog', 'mcp:observe', 'mcp:messaging', 'mcp:settings')`;

/** Report 3 (Work 07aeeb7a F1-F3): bare capability scopes, tedi access keys, saved permissions, api_key bindings and scope ceilings. */
export function identityPreflightChecks(now: Date): PreflightCheck[] {
	const since = new Date(now.getTime() - 30 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const scopes = sql`FROM apps AS a,
		jsonb_each(CASE WHEN jsonb_typeof(a.metadata #> '{mcpConfig,toolScopes}') = 'object' THEN a.metadata #> '{mcpConfig,toolScopes}' ELSE '{}'::jsonb END) AS e(tool, value),
		jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.value) = 'array' THEN e.value ELSE '[]'::jsonb END) AS s(scope)`;
	const noCeiling = sql`coalesce(jsonb_typeof(p.metadata -> 'allowedScopes'), '') <> 'array' AND coalesce(jsonb_typeof(p.metadata -> 'platform'), '') <> 'string'`;
	// Text, not containment, so a value stored as an encoded JSON string counts.
	const saves = (permission: string) =>
		sql`m.custom_permissions::text LIKE ${`%${permission}%`}`;
	return [
		{
			check:
				"tedi access keys by retirement: last replaced before 26 October 2026, when keys without a rotate-at claim could still exist",
			statement: sql`SELECT t.retired_at IS NOT NULL AS retired, count(*)::int AS "accessKeys",
				count(*) FILTER (WHERE left(k.updated_at, 10) < '2026-10-26')::int AS "beforeClaim",
				count(*) FILTER (WHERE t.descope_user_id IS NULL)::int AS "withoutIdentity",
				count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM tedi_secrets i
					WHERE i.tedi_id = k.tedi_id AND i.name = 'DESCOPE_ACCESS_KEY_ID'))::int AS "withoutKeyId"
				FROM tedi_secrets AS k JOIN tedis AS t ON t.id = k.tedi_id
				WHERE k.name = 'DESCOPE_ACCESS_KEY'
				GROUP BY t.retired_at IS NOT NULL ORDER BY t.retired_at IS NOT NULL`,
		},
		{
			check:
				"members and viewers with saved permissions, those holding settings:manage, and of these the ones missing an os:* permission",
			statement: sql`SELECT count(*)::int AS members,
				count(*) FILTER (WHERE jsonb_typeof(m.custom_permissions) = 'string')::int AS "storedAsText",
				count(*) FILTER (WHERE ${saves("settings:manage")})::int AS "settingsManage",
				count(*) FILTER (WHERE ${saves("settings:manage")} AND NOT (${sql.join(
					["read", "author", "run", "publish", "approve", "admin"].map((verb) =>
						saves(`os:${verb}`),
					),
					sql` AND `,
				)}))::int AS "missingOsPermission"
				FROM organization_members AS m
				WHERE m.role NOT IN ('owner', 'admin')
					AND jsonb_typeof(m.custom_permissions) <> 'null'
					AND m.custom_permissions <> '[]'::jsonb`,
		},
		{
			check:
				"apps whose mcpConfig.toolScopes holds one of the nine bare mcp:<area> scopes",
			staleFigure: 22,
			statement: sql`SELECT count(DISTINCT a.id)::int AS apps,
				count(DISTINCT (a.id, e.tool))::int AS entries,
				count(*)::int AS "scopeValues",
				count(DISTINCT a.organization_id)::int AS organizations
				${scopes} WHERE s.scope IN ${BARE_CAPABILITY_SCOPES}`,
		},
		{
			check:
				"apps whose mcpConfig.toolScopes holds another bare mcp:<word> scope",
			statement: sql`SELECT count(DISTINCT a.id)::int AS apps, count(*)::int AS "scopeValues"
				${scopes} WHERE s.scope ~ '^mcp:[a-z_-]+$' AND s.scope NOT IN ${BARE_CAPABILITY_SCOPES}`,
		},
		{
			check: "active api_key principals by bound key last use",
			staleFigure: 41,
			statement: sql`SELECT count(*)::int AS active,
				count(*) FILTER (WHERE k.id IS NULL)::int AS "noKeyRow",
				count(*) FILTER (WHERE k.id IS NOT NULL AND k.revoked_at IS NULL AND coalesce(k.status, 'active') = 'active')::int AS "liveKey",
				count(*) FILTER (WHERE left(k.last_used_at, 10) >= ${since})::int AS "usedWithin30Days",
				count(*) FILTER (WHERE left(k.last_used_at, 10) < ${since})::int AS "usedOlder",
				count(*) FILTER (WHERE k.id IS NOT NULL AND k.last_used_at IS NULL)::int AS "neverUsed",
				count(*) FILTER (WHERE left(k.last_used_at, 10) >= ${since} AND k.revoked_at IS NULL AND coalesce(k.status, 'active') = 'active')::int AS "liveKeyUsedWithin30Days"
				FROM external_agent_principals AS p
				LEFT JOIN api_keys AS k ON k.id = p.credential_binding_id AND k.organization_id = p.organization_id
				WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'`,
		},
		{
			check:
				"active API-key bindings by key state and recorded use; authenticated replacement candidates",
			statement: sql`WITH bindings AS (
				SELECT p.id, p.organization_id,
					coalesce(nullif(p.metadata ->> 'representedUserId', ''),
						CASE WHEN p.created_by_type = 'user' THEN p.created_by_id END) AS owner_id,
					CASE WHEN k.id IS NULL THEN 'missing'
						WHEN k.revoked_at IS NOT NULL OR k.status = 'revoked' THEN 'revoked'
						WHEN k.status IS DISTINCT FROM 'active' THEN 'other'
						WHEN k.expires_at::timestamptz <= ${now.toISOString()}::timestamptz THEN 'expired'
						ELSE 'live' END AS key_state,
					CASE WHEN k.id IS NULL THEN 'unknown' WHEN k.last_used_at IS NULL THEN 'never recorded'
						WHEN left(k.last_used_at, 10) >= ${since} THEN 'within 30 days' ELSE 'older' END AS usage
				FROM external_agent_principals p
				LEFT JOIN api_keys k ON (k.organization_id, k.id) = (p.organization_id, p.credential_binding_id)
				WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'
			), legacy_harnesses AS (
				SELECT DISTINCT s.organization_id, s.principal_id, s.harness
				FROM bindings b JOIN external_agent_sessions s ON (s.organization_id, s.principal_id) = (b.organization_id, b.id)
			), evidence AS MATERIALIZED (
				-- Verify recent sessions once, even when several keys share an owner and harness.
				SELECT DISTINCT r.organization_id, s.harness,
					CASE WHEN r.credential_binding_type = 'owner_user' THEN r.credential_binding_id
						ELSE r.created_by_id END AS owner_id
				FROM external_agent_principals r
				JOIN external_agent_sessions s ON (s.organization_id, s.principal_id) = (r.organization_id, r.id)
				WHERE r.organization_id IN (SELECT organization_id FROM bindings)
					AND r.status = 'active' AND s.identity_source = 'explicit'
					AND s.started_at >= ${since}
					AND ((r.credential_binding_type = 'owner_user'
						AND s.status = 'active' AND s.metadata @> '{"ownerBound":true,"source":"mcp-plugin"}')
					OR (r.credential_binding_type = 'aih_m2m' AND r.created_by_type = 'user'
						AND jsonb_typeof(r.metadata -> 'allowedScopes') = 'array'
						AND jsonb_path_exists(r.metadata, '$.allowedScopes[*] ? (@.type() == "string" && @ != "")')
						AND EXISTS (SELECT 1 FROM external_agent_workload_token_uses w
							WHERE (w.organization_id, w.principal_id) = (r.organization_id, r.id)
								AND w.id = s.metadata ->> 'workloadExchangeId' AND w.subject = r.metadata ->> 'aihClientId'
								AND w.consumed_at >= ${since})))
			), candidates AS (
				SELECT DISTINCT b.organization_id, b.id
				FROM bindings b JOIN legacy_harnesses old
					ON (old.organization_id, old.principal_id) = (b.organization_id, b.id)
				JOIN evidence e ON (e.organization_id, e.owner_id, e.harness) = (b.organization_id, b.owner_id, old.harness)
			), reconciled AS (
				SELECT b.*, m.id IS NOT NULL AS mapped,
					jsonb_path_exists(o.metadata #> '{delegatedApprovals,leadAgents}', '$.* ? (@ == $id)',
						jsonb_build_object('id', b.id)) AS lead_ref,
					jsonb_path_exists(o.metadata -> 'decisionLearning', 'strict $.** ? (@ == $id || @ == $actor || @ == $agent)',
						jsonb_build_object('id', b.id, 'actor', 'external_agent:' || b.id, 'agent', 'agent:' || b.id), true) AS learning_ref,
					m.id IS NOT NULL AND candidate.id IS NOT NULL AS authenticated_candidate
				FROM bindings b JOIN organizations o ON o.id = b.organization_id
				LEFT JOIN candidates candidate ON (candidate.organization_id, candidate.id) = (b.organization_id, b.id)
				LEFT JOIN users u ON u.id = b.owner_id
				LEFT JOIN organization_members m ON m.organization_id = b.organization_id AND m.user_id = u.id
					AND m.status = 'active' AND m.kind = 'human'
			)
			SELECT key_state AS "keyState", usage, count(*)::int AS bindings,
				count(*) FILTER (WHERE mapped)::int AS "mappedOwner",
				count(*) FILTER (WHERE authenticated_candidate)::int AS "withAuthenticatedCandidate",
				count(*) FILTER (WHERE lead_ref)::int AS "leadAgentsReferences",
				count(*) FILTER (WHERE learning_ref)::int AS "decisionLearningReferences"
			FROM reconciled GROUP BY key_state, usage ORDER BY key_state, usage`,
		},
		{
			check:
				"active human members without a canonical user and eligible for re-invitation",
			staleFigure: 9,
			statement: sql`SELECT count(*)::int AS "withoutCanonicalUser",
				count(*) FILTER (WHERE m.last_active_at IS NULL AND m.invite_accepted_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = m.descope_user_id)
					AND NOT EXISTS (SELECT 1 FROM principal_identities i WHERE i.principal_type = 'user'
						AND i.subject = m.descope_user_id))::int AS eligible
				FROM organization_members m
				WHERE m.kind = 'human' AND m.status = 'active' AND m.user_id IS NULL`,
		},
		{
			check: "external_agent_principals by binding and status",
			statement: sql`SELECT p.credential_binding_type AS binding, p.status AS status,
				count(*)::int AS principals,
				count(*) FILTER (WHERE ${noCeiling})::int AS "withoutScopeCeiling"
				FROM external_agent_principals AS p
				GROUP BY p.credential_binding_type, p.status
				ORDER BY p.credential_binding_type, p.status`,
		},
	];
}
