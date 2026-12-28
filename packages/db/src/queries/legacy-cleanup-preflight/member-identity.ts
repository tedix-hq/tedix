import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

// Canonical users a provider subject names: a users.id stored directly, or an
// active Descope identity mapping. Email is never treated as a mapping.
const subjectUsers = (subject: ReturnType<typeof sql>) => sql`
	SELECT u.id AS uid FROM users u WHERE u.id = ${subject}
	UNION
	SELECT u.id FROM principal_identities i JOIN users u ON u.id = i.principal_id
		WHERE i.provider = 'descope' AND i.principal_type = 'user'
		AND i.status = 'active' AND i.subject = ${subject}`;

const MEMBERS = sql`WITH rows AS (
	SELECT m.id, m.organization_id, m.kind, coalesce(m.status, 'none') AS status,
		m.role, m.user_id, m.email, m.invited_at, m.invited_by,
		m.last_active_at IS NULL AND m.invite_accepted_at IS NULL AS unused,
		m.descope_user_id LIKE 'pending:%' AS pending,
		EXISTS (SELECT 1 FROM tedis t WHERE t.descope_user_id = m.descope_user_id) AS tedi,
		(SELECT count(*) FROM (${subjectUsers(sql`m.descope_user_id`)}) s) AS targets,
		(SELECT min(s.uid) FROM (${subjectUsers(sql`m.descope_user_id`)}) s) AS target,
		m.user_id IN (${subjectUsers(sql`m.descope_user_id`)}) AS "namesOwnUser"
	FROM organization_members m
)`;

/** Report 3 (Work 6d9a2fac): every membership row and inviter, before descope_user_id is removed. */
export function memberIdentityPreflightChecks(): PreflightCheck[] {
	return [
		{
			check: "memberships by kind, status, canonical user and subject",
			statement: sql`${MEMBERS}
				SELECT kind, status, user_id IS NOT NULL AS linked,
					CASE WHEN pending THEN 'pending'
						WHEN user_id IS NOT NULL AND "namesOwnUser" THEN 'own user'
						WHEN targets > 1 THEN 'several users'
						WHEN targets = 1 AND user_id IS NOT NULL THEN 'other user'
						WHEN targets = 1 THEN 'one user'
						WHEN tedi THEN 'tedi'
						ELSE 'unmapped' END AS subject,
					count(*)::int AS rows,
					count(*) FILTER (WHERE user_id IS NOT NULL AND NOT EXISTS
						(SELECT 1 FROM users u WHERE u.id = user_id))::int AS "missingUser"
				FROM rows GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
		},
		{
			check: "memberships without a canonical user by backfill outcome",
			statement: sql`${MEMBERS}
				SELECT CASE
						WHEN targets = 1 AND (EXISTS (SELECT 1 FROM organization_members o
								WHERE o.organization_id = r.organization_id AND o.user_id = r.target)
							OR EXISTS (SELECT 1 FROM rows o WHERE o.organization_id = r.organization_id
								AND o.id <> r.id AND o.user_id IS NULL AND o.target = r.target))
							THEN 'duplicate target'
						WHEN targets = 1 THEN 'link'
						WHEN targets > 1 THEN 'ambiguous'
						WHEN tedi AND EXISTS (SELECT 1 FROM organization_members m JOIN tedis t
							ON t.descope_user_id = m.descope_user_id
							WHERE m.id = r.id AND t.retired_at IS NULL) THEN 'tedi'
						WHEN tedi THEN 'retired tedi'
						WHEN status = 'invited' THEN 'already invited'
						WHEN status = 'active' AND kind = 'human' AND unused THEN 'return to invited'
						ELSE 'unresolved' END AS outcome,
					r.kind, r.status, r.role, r.pending, count(*)::int AS rows,
					count(*) FILTER (WHERE EXISTS
						(SELECT 1 FROM users u WHERE lower(u.email) = lower(r.email)))::int AS "emailHasUser"
				FROM rows r WHERE r.user_id IS NULL
				GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5`,
		},
		{
			check:
				"linked memberships whose first active sign-in identity differs from the stored subject",
			statement: sql`SELECT m.kind, coalesce(m.status, 'none') AS status,
					count(*)::int AS rows,
					count(*) FILTER (WHERE i.first IS NULL)::int AS "withoutIdentity",
					count(*) FILTER (WHERE i.first <> m.descope_user_id)::int AS "differentFirst",
					count(*) FILTER (WHERE m.descope_user_id <> m.user_id
						AND NOT coalesce(m.descope_user_id = ANY(i.subjects), false))::int AS "storedNotListed",
					count(*) FILTER (WHERE cardinality(i.subjects) > 1)::int AS "severalIdentities"
				FROM organization_members m
				LEFT JOIN LATERAL (
					SELECT array_agg(p.subject ORDER BY p.created_at, p.id) AS subjects,
						(array_agg(p.subject ORDER BY p.created_at, p.id))[1] AS first
					FROM principal_identities p
					WHERE p.principal_type = 'user' AND p.principal_id = m.user_id
						AND p.provider = 'descope' AND p.status = 'active'
				) i ON true
				WHERE m.user_id IS NOT NULL
				GROUP BY 1, 2 ORDER BY 1, 2`,
		},
		{
			check: "inviters by status and shape",
			statement: sql`${MEMBERS}
				SELECT status,
					CASE WHEN invited_by IS NULL THEN 'none'
						WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = invited_by) THEN 'user'
						WHEN (SELECT count(*) FROM (${subjectUsers(sql`rows.invited_by`)}) s) = 1 THEN 'subject of one user'
						WHEN (SELECT count(*) FROM (${subjectUsers(sql`rows.invited_by`)}) s) > 1 THEN 'subject of several users'
						WHEN EXISTS (SELECT 1 FROM tedis t WHERE t.id = invited_by) THEN 'tedi'
						WHEN EXISTS (SELECT 1 FROM tedis t WHERE t.descope_user_id = invited_by) THEN 'tedi subject'
						WHEN EXISTS (SELECT 1 FROM external_agent_principals p WHERE p.id = invited_by) THEN 'external agent'
						ELSE 'unmapped' END AS inviter,
					count(*)::int AS rows,
					count(invited_at)::int AS "withInvitedAt"
				FROM rows GROUP BY 1, 2 ORDER BY 1, 2`,
		},
		{
			check:
				"organizations whose active human owners all lack a canonical user",
			statement: sql`SELECT count(*)::int AS organizations FROM (
				SELECT organization_id FROM organization_members
				WHERE role = 'owner' AND kind = 'human' AND status = 'active'
				GROUP BY organization_id HAVING count(user_id) = 0) o`,
		},
	];
}
