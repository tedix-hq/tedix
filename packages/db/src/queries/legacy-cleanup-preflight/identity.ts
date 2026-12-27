import { sql } from "drizzle-orm";
import { memberIdentityPreflightChecks } from "./member-identity";
import type { PreflightCheck } from "./types";

const BARE_CAPABILITY_SCOPES = sql`('mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills', 'mcp:content', 'mcp:catalog', 'mcp:observe', 'mcp:messaging', 'mcp:settings')`;

/** Report 3 (Work 07aeeb7a F1-F3): bare capability scopes, tedi access keys, saved permissions and scope ceilings. */
export function identityPreflightChecks(): PreflightCheck[] {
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
			check:
				"active members by kind who would lose access without the Descope subject fallback",
			statement: sql`SELECT m.kind AS kind, count(*)::int AS members,
				count(*) FILTER (WHERE m.user_id IS NULL)::int AS "withoutUserId",
				count(*) FILTER (WHERE m.user_id IS NULL AND EXISTS (SELECT 1 FROM principal_identities i
					JOIN users u ON u.id = i.principal_id
					WHERE i.principal_type = 'user' AND i.status = 'active' AND i.subject = m.descope_user_id
						AND NOT EXISTS (SELECT 1 FROM organization_members o
							WHERE o.organization_id = m.organization_id AND o.user_id = i.principal_id)))::int AS "linkableByIdentity",
				count(*) FILTER (WHERE m.user_id IS NULL AND m.last_active_at IS NULL AND m.invite_accepted_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = m.descope_user_id)
					AND NOT EXISTS (SELECT 1 FROM principal_identities i WHERE i.principal_type = 'user'
						AND i.subject = m.descope_user_id)
					AND coalesce(m.email, '') = '')::int AS "eligibleWithoutEmail",
				count(*) FILTER (WHERE m.user_id IS NOT NULL)::int AS "userIdWithoutActiveIdentity"
				FROM organization_members AS m
				WHERE m.status = 'active' AND (m.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM principal_identities i
					WHERE i.principal_type = 'user' AND i.status = 'active'
						AND i.subject = m.descope_user_id AND i.principal_id = m.user_id))
				GROUP BY m.kind ORDER BY m.kind`,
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
		...memberIdentityPreflightChecks(),
	];
}
