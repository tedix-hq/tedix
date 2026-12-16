/**
 * Query plans for the reviewed production report catalog. Postgres plans use
 * plain `EXPLAIN`, which plans the statement without running it.
 */

import { sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreStore } from "../core-store/dialect";
import {
	buildScorecardActivityAttemptsQuery,
	buildScorecardHistoryAttemptsQuery,
	buildScorecardSessionsQuery,
} from "./work-items/agent-scorecard";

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
 * Plans of the scorecard reads (Work 4a2f7397) for one organization. The
 * session read is planned for a full chunk of placeholder Work ids, the
 * largest list one statement binds.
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
			name: "scorecard_sessions_for_work_chunk",
			query: buildScorecardSessionsQuery(db, input.orgId, workIds),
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
