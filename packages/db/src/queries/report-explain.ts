/**
 * Query plans for the reviewed production report catalog. Postgres plans use
 * plain `EXPLAIN`, which plans the statement without running it.
 */

import { sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreStore } from "../core-store/dialect";
import {
	buildScorecardActivityAttemptsQuery,
	buildScorecardCodeRunsQuery,
	buildScorecardHomeRunsQuery,
} from "./work-items/agent-scorecard-activity-queries";
import {
	buildScorecardAsksQuery,
	buildScorecardHistoryAttemptsQuery,
} from "./work-items/agent-scorecard-history-queries";
import { buildScorecardSessionsQuery } from "./work-items/agent-scorecard-sessions";
import { buildRunnerUsageQueries } from "./work-items/runner-usage";
import type { D1_RETENTION_TABLES } from "./d1-retention-tables";

/** A plan line, indented by its depth in the plan tree. */
export async function explainReportQuery(
	db: DbQueryClient,
	query: { getSQL(): SQL },
): Promise<string[]> {
	if (coreStore(db) === "postgres") {
		const rows = (await db.all(
			sql`EXPLAIN (COSTS TRUE, FORMAT TEXT) ${query.getSQL()}`,
		)) as Array<Record<string, unknown>>;
		return rows.map((row) => String(row["QUERY PLAN"] ?? ""));
	}
	const rows = (await db.all(
		sql`EXPLAIN QUERY PLAN ${query.getSQL()}`,
	)) as Array<{ id: number; parent: number; detail: string }>;
	const depth = new Map<number, number>();
	return rows.map((row) => {
		const level = (depth.get(Number(row.parent)) ?? -1) + 1;
		depth.set(Number(row.id), level);
		return `${"  ".repeat(level)}${row.detail}`;
	});
}

/**
 * Plans of the scorecard reads (Work 4a2f7397, 7def2138) for one
 * organization. The session and ask reads are planned for a full chunk of
 * placeholder Work ids, the largest list one statement binds; the skill-run
 * read for placeholder tedi ids.
 */
export async function explainAgentScorecardReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const now = input.now.toISOString();
	const day = (days: number) =>
		new Date(input.now.getTime() - days * 86_400_000).toISOString();
	const workIds = Array.from(
		{ length: 500 },
		(_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
	);
	const statements = [
		{
			name: "scorecard_history_attempts_30d",
			query: buildScorecardHistoryAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(30),
				now,
			}),
		},
		{
			name: "scorecard_activity_attempts_24h",
			query: buildScorecardActivityAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(1),
				now,
			}),
		},
		{
			name: "scorecard_home_runs_24h",
			query: buildScorecardHomeRunsQuery(db, {
				orgId: input.orgId,
				since: day(1),
				now,
			}),
		},
		{
			name: "scorecard_skill_runs_24h",
			query: buildScorecardCodeRunsQuery(
				db,
				{ orgId: input.orgId, since: day(1), now },
				workIds.slice(0, 50),
			),
		},
		{
			name: "scorecard_asks_for_work_chunk",
			query: buildScorecardAsksQuery(
				db,
				{ orgId: input.orgId, since: day(30), now },
				workIds,
			),
		},
		{
			name: "scorecard_sessions_for_work_chunk",
			query: buildScorecardSessionsQuery(
				db,
				input.orgId,
				"codex",
				workIds,
				workIds,
			),
		},
	];
	const plans: Array<{ name: string; plan: string[] }> = [];
	for (const statement of statements)
		plans.push({
			name: statement.name,
			plan: await explainReportQuery(db, statement.query),
		});
	return plans;
}

/** Plans of the 7-day runner usage report (Work 9cc6625e) for one organization. */
export async function explainRunnerUsageReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const queries = buildRunnerUsageQueries(db, {
		orgId: input.orgId,
		from: new Date(input.now.getTime() - 7 * 86_400_000).toISOString(),
		to: input.now.toISOString(),
		hourly: false,
	});
	const names = [
		"runner_usage_groups_7d",
		"runner_usage_unpriced_7d",
		"runner_usage_plan_runs_7d",
		"runner_usage_projects_7d",
	];
	const plans: Array<{ name: string; plan: string[] }> = [];
	for (const [index, query] of queries.entries())
		plans.push({
			name: names[index]!,
			plan: await explainReportQuery(db, query),
		});
	return plans;
}

export async function estimatedTableRows(
	db: DbQueryClient,
	tableName: string,
	table: (typeof D1_RETENTION_TABLES)[string]["table"],
): Promise<number | null> {
	if (coreStore(db) === "postgres") {
		const [row] =
			(await db.all(sql`SELECT coalesce(sum(greatest(c.reltuples, 0)), 0) AS estimated_rows
			FROM pg_class c
			WHERE c.oid = to_regclass(${tableName})
				OR c.oid IN (SELECT i.inhrelid FROM pg_inherits i WHERE i.inhparent = to_regclass(${tableName}))`)) as Array<{
				estimated_rows: number | string | null;
			}>;
		const value = Number(row?.estimated_rows ?? Number.NaN);
		return Number.isFinite(value) ? Math.round(value) : null;
	}
	const [row] = (await db.all(
		sql`SELECT (SELECT max(rowid) FROM ${table}) - (SELECT min(rowid) FROM ${table}) + 1 AS estimated_rows`,
	)) as Array<{ estimated_rows: number | null }>;
	return row?.estimated_rows == null ? 0 : Number(row.estimated_rows);
}

export function utcDay(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value))
		return new Date(value * 1000).toISOString().slice(0, 10);
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value))
		return value.slice(0, 10);
	return null;
}
