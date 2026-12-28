import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

const COLUMN = "descope_user_id";

/**
 * Report 3 (Work d55e2d5e): whether organization_members.descope_user_id is
 * gone, what still names it, and whether every active member can sign in.
 * Reads the same before and after the drop.
 */
export function identityPreflightChecks(): PreflightCheck[] {
	return [
		{
			check: "stored sign-in subject column and objects that name it",
			statement: sql`SELECT
				(SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'organization_members'::regclass
					AND attname = ${COLUMN} AND NOT attisdropped) AS columns,
				(SELECT count(*)::int FROM pg_indexes WHERE tablename = 'organization_members'
					AND indexdef LIKE '%' || ${COLUMN} || '%') AS indexes,
				(SELECT count(*)::int FROM pg_trigger WHERE tgrelid = 'organization_members'::regclass
					AND pg_get_triggerdef(oid) LIKE '%' || ${COLUMN} || '%') AS triggers,
				(SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'public'::regnamespace
					AND prosrc LIKE '%organization_members%' AND prosrc LIKE '%' || ${COLUMN} || '%') AS functions,
				(SELECT count(*)::int FROM pg_views WHERE schemaname = 'public'
					AND definition LIKE '%organization_members%' AND definition LIKE '%' || ${COLUMN} || '%') AS views`,
		},
		{
			check: "memberships by kind, status and sign-in",
			statement: sql`SELECT m.kind, coalesce(m.status, 'none') AS status,
					m.user_id IS NOT NULL AS linked, count(*)::int AS rows,
					count(*) FILTER (WHERE m.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM principal_identities i
						WHERE i.principal_type = 'user' AND i.principal_id = m.user_id
							AND i.provider = 'descope' AND i.status = 'active'))::int AS "withoutIdentity"
				FROM organization_members m GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
		},
		{
			check: "old values and the ended tedi seat kept for a rebuild",
			statement: sql`SELECT
					(SELECT count(*)::int FROM jsonb_to_recordset(c.cursor -> 'memberships') AS k(descope_user_id text)
						WHERE k.descope_user_id IS NOT NULL) AS "values",
					jsonb_array_length(c.cursor -> 'memberships') AS memberships,
					jsonb_array_length(c.cursor -> 'endedSeats') AS seats,
					(SELECT count(*)::int FROM jsonb_to_recordset(c.cursor -> 'endedSeats') AS k(id text)
						JOIN organization_members m ON m.id = k.id AND m.status = 'deactivated') AS deactivated
				FROM platform_cron_checkpoints c WHERE c.schedule_id = 'member-sign-in-column-copy'`,
		},
		{
			check: "organizations whose active human owners all lack a user",
			statement: sql`SELECT count(*)::int AS organizations FROM (
				SELECT organization_id FROM organization_members
				WHERE role = 'owner' AND kind = 'human' AND status = 'active'
				GROUP BY organization_id HAVING count(user_id) = 0) o`,
		},
	];
}
