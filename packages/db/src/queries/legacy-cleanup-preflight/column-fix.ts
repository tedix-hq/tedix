import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { LegacyCleanupPreflightRow } from "../production-reports";
import type { PreflightCheck } from "./types";

/** Column tightenings approved on f77380ae: the table, the column and what a violating row holds. */
const TIGHTENINGS = [
	["competency_observations", "evaluator_type", "null"],
	["learning_improvement_proposals", "certification_evidence_refs", "nonempty"],
	["harness_versions", "org_id", "null"],
	["trace_bundles", "org_id", "null"],
	["harness_eval_results", "org_id", "null"],
	["harness_eval_runs", "org_id", "null"],
	["users", "updated_at", "null"],
	["tenant_bundles", "deployed_at", "null"],
	["runtime_profiles", "published_at", "null"],
	["policy_packs", "published_at", "null"],
	["workspace_template_sets", "published_at", "null"],
] as const;

/**
 * Report 2 (Work f77380ae F1, 01bc41ce): rows that would violate each approved
 * tightening, and the rows each approved data fix rewrites. A column already
 * NOT NULL or already dropped reports its state from the catalog instead.
 */
export async function columnFixPreflightChecks(
	db: DbQueryClient,
): Promise<{ columns: LegacyCleanupPreflightRow[]; checks: PreflightCheck[] }> {
	const catalog =
		(await db.all(sql`SELECT table_name, column_name, is_nullable, data_type
		FROM information_schema.columns
		WHERE table_schema = current_schema()
			AND (table_name::text, column_name::text) IN (${sql.join(
				TIGHTENINGS.map(([table, column]) => sql`(${table}, ${column})`),
				sql`, `,
			)})`)) as Array<{
			table_name: string;
			column_name: string;
			is_nullable: string;
			data_type: string;
		}>;
	const columns: LegacyCleanupPreflightRow[] = [];
	const checks: PreflightCheck[] = [];
	for (const [table, column, violation] of TIGHTENINGS) {
		const found = catalog.find(
			(row) => row.table_name === table && row.column_name === column,
		);
		const check = `${table}.${column} ${violation === "null" ? "NULL" : "non-empty"} (tightening)`;
		if (!found) {
			columns.push({ check, staleFigure: 0, columnState: "dropped" });
			continue;
		}
		if (violation === "null" && found.is_nullable === "NO") {
			columns.push({ check, staleFigure: 0, columnState: "not_null", rows: 0 });
			continue;
		}
		const ref = sql`${sql.identifier(table)}.${sql.identifier(column)}`;
		const where =
			violation === "null"
				? sql`${ref} IS NULL`
				: found.data_type === "jsonb"
					? sql`jsonb_typeof(${ref}) = 'array' AND jsonb_array_length(${ref}) > 0`
					: sql`coalesce(${ref}::text, '') NOT IN ('', '[]')`;
		checks.push({
			check,
			staleFigure: 0,
			statement: sql`SELECT ${violation === "null" ? "nullable" : "present"}::text AS "columnState", count(*)::int AS rows FROM ${sql.identifier(table)} WHERE ${where}`,
		});
	}
	checks.push(
		{
			check: "failed agent_session_events with an inline body",
			staleFigure: 1173,
			statement: sql`SELECT count(*)::int AS rows FROM agent_session_events
				WHERE status = 'failed' AND body_r2_key IS NULL`,
		},
		{
			check: "agent_session_events with an inline body (any status)",
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE status = 'processed' AND body_archived_at IS NULL)::int AS "processedUnarchived"
				FROM agent_session_events WHERE body_r2_key IS NULL`,
		},
		{
			check: "organizations without a boolean features.os",
			staleFigure: 30,
			statement: sql`SELECT count(*)::int AS rows FROM organizations
				WHERE coalesce(jsonb_typeof(features -> 'os'), '') <> 'boolean'`,
		},
		{
			check: "work_attempts.external_session_key without a harness prefix",
			staleFigure: 1936,
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE executor_type = 'external_agent')::int AS "externalAgent",
				count(*) FILTER (WHERE finished_at IS NULL)::int AS unfinished
				FROM work_attempts
				WHERE external_session_key IS NOT NULL AND position(':' in external_session_key) = 0`,
		},
		{
			check: "external_agent_sessions.external_session_key without a prefix",
			staleFigure: 6,
			statement: sql`SELECT count(*)::int AS rows FROM external_agent_sessions
				WHERE position(':' in external_session_key) = 0`,
		},
		{
			check: "users.id that is not a UUID",
			staleFigure: 14,
			statement: sql`SELECT count(*)::int AS rows FROM users
				WHERE id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
		},
		{
			check: "cms_sites.custom_domain without a domain claim",
			staleFigure: 1,
			statement: sql`SELECT count(*)::int AS rows FROM cms_sites AS s
				WHERE s.custom_domain IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM cms_domain_claims AS c WHERE c.hostname = s.custom_domain)`,
		},
	);
	return { columns, checks };
}
