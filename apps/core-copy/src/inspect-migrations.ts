/**
 * Read-only state for the two migrations after tedi-call-costs-sequence:
 * the schema-runner ledger, the priority column, the partial unique indexes,
 * and duplicate groups that would make those indexes fail. Fixed queries only.
 */
import type { PgQuery } from "../../../scripts/db/core-copy.ts";

export async function inspectPendingMigrations(query: PgQuery) {
	const one = async (sql: string) => (await query(sql, [])).rows;
	return {
		ledger: await one(
			`SELECT name, applied_at FROM core_copy_migrations ORDER BY name DESC LIMIT 6`,
		),
		ledgerCount: (
			await one(`SELECT count(*)::int AS n FROM core_copy_migrations`)
		)[0],
		priorityLevelColumn: await one(
			`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'work_items' AND column_name = 'priority_level'`,
		),
		indexes: await one(
			`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
			AND indexname IN ('uniq_org_member_user', 'uniq_org_purpose_active')`,
		),
		duplicateMemberGroups: (
			await one(
				`SELECT count(*)::int AS groups, coalesce(sum(n), 0)::int AS rows FROM (
				SELECT count(*) AS n FROM organization_members WHERE user_id IS NOT NULL
				GROUP BY organization_id, user_id HAVING count(*) > 1) d`,
			)
		)[0],
		duplicateActiveCharterGroups: (
			await one(
				`SELECT count(*)::int AS groups, coalesce(sum(n), 0)::int AS rows FROM (
				SELECT count(*) AS n FROM organization_purpose_charters WHERE status = 'active'
				GROUP BY org_id HAVING count(*) > 1) d`,
			)
		)[0],
		workItemPriorities: await one(
			`SELECT priority, count(*)::int AS n FROM work_items GROUP BY priority ORDER BY n DESC`,
		),
	};
}
