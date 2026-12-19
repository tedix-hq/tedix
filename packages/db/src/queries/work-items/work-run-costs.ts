import { and, eq, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../../schema/work-attempts";

/**
 * What the finished runs of each Work Item cost together, for the Work list.
 * It sums the runner's estimate the way the Work item page does: a run that
 * reported none, or $0 on an unknown cost basis, is counted in `unreported`
 * and never added as $0, so a partial total can say it is partial.
 */
export async function sumWorkItemRunCosts(
	db: DbQueryClient,
	params: { orgId: string; workItemIds: string[] },
) {
	const totals = new Map<
		string,
		{ usd: number | null; runs: number; unreported: number }
	>();
	const ids = [...new Set(params.workItemIds)];
	if (!ids.length) return totals;
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const estimate = outcomes.estimatedCostUsd;
	const reported = sql`CASE WHEN ${estimate} < 0 THEN NULL
		WHEN ${estimate} = 0 AND ${jsonRead(db, outcomes.metadata, ["costBasis"])} = 'unknown' THEN NULL
		ELSE ${estimate} END`;
	// D1 binds at most 100 parameters; 90 IDs plus the org stay under it.
	const chunk = coreStore(db) === "postgres" ? ids.length : 90;
	for (let offset = 0; offset < ids.length; offset += chunk) {
		const rows = await db
			.select({
				workItemId: outcomes.workItemId,
				usd: sql<number | null>`SUM(${reported})`.as("run_cost_usd"),
				runs: sql<number>`COUNT(*)`.mapWith(Number).as("run_count"),
				reported: sql<number>`COUNT(${reported})`
					.mapWith(Number)
					.as("run_cost_reported"),
			})
			.from(outcomes)
			.where(
				and(
					eq(outcomes.orgId, params.orgId),
					inArray(outcomes.workItemId, ids.slice(offset, offset + chunk)),
				),
			)
			.groupBy(outcomes.workItemId);
		for (const row of rows) {
			const usd = row.usd === null ? null : Number(row.usd);
			totals.set(row.workItemId, {
				usd: row.reported > 0 && Number.isFinite(usd) ? usd : null,
				runs: row.runs,
				unreported: row.runs - row.reported,
			});
		}
	}
	return totals;
}
