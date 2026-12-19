import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

const BARE_CAPABILITY_SCOPES = sql`('mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills', 'mcp:content', 'mcp:catalog', 'mcp:observe', 'mcp:messaging', 'mcp:settings')`;

/** Report 3 (Work 07aeeb7a F1-F3): bare capability scopes, api_key bindings and scope ceilings. */
export function identityPreflightChecks(now: Date): PreflightCheck[] {
	const since = new Date(now.getTime() - 30 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const scopes = sql`FROM apps AS a,
		jsonb_each(CASE WHEN jsonb_typeof(a.metadata #> '{mcpConfig,toolScopes}') = 'object' THEN a.metadata #> '{mcpConfig,toolScopes}' ELSE '{}'::jsonb END) AS e(tool, value),
		jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.value) = 'array' THEN e.value ELSE '[]'::jsonb END) AS s(scope)`;
	const noCeiling = sql`coalesce(jsonb_typeof(p.metadata -> 'allowedScopes'), '') <> 'array' AND coalesce(jsonb_typeof(p.metadata -> 'platform'), '') <> 'string'`;
	return [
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
