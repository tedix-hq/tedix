import { sql } from "drizzle-orm";
import { memberIdentityPreflightChecks } from "./member-identity";
import type { PreflightCheck } from "./types";

/** Report 3 (Work ad1b8d1d, 6d9a2fac): members by the identity they sign in with. */
export function identityPreflightChecks(): PreflightCheck[] {
	return [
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
		...memberIdentityPreflightChecks(),
	];
}
