import {
	DEFAULT_EVAL_LANE,
	type HarnessEvalSummary,
} from "@tedix/api-contract/schemas/harness-eval";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { HarnessEvalResultRow } from "../../schema/harness-evaluations";
import { harnessEvalResults } from "../../schema-pg/tables/evaluations";

export interface ListEvalResultsOptions {
	organizationId: string;
	resultId?: string;
	harnessVersionId?: string;
	tediId?: string;
	limit?: number;
}

/**
 * Eval results filtered by organization, result ID, harness version, and/or
 * tedi, newest first. Archived rows suppress inline body columns so callers
 * must resolve them from the verified R2 object.
 */
export async function listEvalResults(
	db: DbQueryClient,
	options: ListEvalResultsOptions,
): Promise<HarnessEvalResultRow[]> {
	const conditions = [eq(harnessEvalResults.orgId, options.organizationId)];
	if (options.resultId !== undefined) {
		conditions.push(eq(harnessEvalResults.id, options.resultId));
	}
	if (options.harnessVersionId) {
		conditions.push(
			eq(harnessEvalResults.harnessVersionId, options.harnessVersionId),
		);
	}
	if (options.tediId) {
		conditions.push(eq(harnessEvalResults.tediId, options.tediId));
	}
	const rows = await db
		.select({
			...getColumns(harnessEvalResults),
			gates:
				sql`case when ${harnessEvalResults.archiveBodySha256} is null then ${harnessEvalResults.gates} end`
					.mapWith(harnessEvalResults.gates)
					.as("gates"),
			metadata:
				sql`case when ${harnessEvalResults.archiveBodySha256} is null then ${harnessEvalResults.metadata} end`
					.mapWith(harnessEvalResults.metadata)
					.as("metadata"),
		})
		.from(harnessEvalResults)
		.where(and(...conditions))
		.orderBy(desc(harnessEvalResults.createdAt))
		.limit(options.limit ?? 50);
	return rows;
}

/** Read the counts and latest results in one snapshot, returning at most one row per lane. */
export async function getEvalSummaryForVersion(
	db: DbQueryClient,
	harnessVersionId: string,
): Promise<HarnessEvalSummary> {
	const version = eq(harnessEvalResults.harnessVersionId, harnessVersionId);
	const lane = sql<string>`coalesce(nullif(${harnessEvalResults.lane}, ''), ${DEFAULT_EVAL_LANE})`;
	const counts = db
		.select({
			total: sql`count(*)`.mapWith(Number).as("eval_total"),
			passedCount:
				sql`coalesce(sum(case when ${harnessEvalResults.passed} then 1 else 0 end), 0)`
					.mapWith(Number)
					.as("eval_passed_count"),
		})
		.from(harnessEvalResults)
		.where(version)
		.as("eval_counts");
	// Use the same tie-breaker for the overall latest result and each lane.
	const latest = db
		.select({
			score: harnessEvalResults.score,
			createdAt: harnessEvalResults.createdAt,
		})
		.from(harnessEvalResults)
		.where(version)
		.orderBy(desc(harnessEvalResults.createdAt), harnessEvalResults.id)
		.limit(1)
		.as("latest_eval");
	const rankedLanes = db
		.select({
			lane: lane.as("eval_lane"),
			passed: harnessEvalResults.passed,
			createdAt: harnessEvalResults.createdAt,
			id: harnessEvalResults.id,
			rank: sql<number>`row_number() over (partition by ${lane} order by ${harnessEvalResults.createdAt} desc, ${harnessEvalResults.id})`.as(
				"lane_rank",
			),
		})
		.from(harnessEvalResults)
		.where(version)
		.as("ranked_eval_lanes");

	const rows = await db
		.select({
			total: counts.total,
			passedCount: counts.passedCount,
			latestScore: latest.score,
			latestCreatedAt: latest.createdAt,
			lane: rankedLanes.lane,
			passed: rankedLanes.passed,
		})
		.from(counts)
		.leftJoin(latest, sql`true`)
		.leftJoin(rankedLanes, eq(rankedLanes.rank, 1))
		.orderBy(desc(rankedLanes.createdAt), rankedLanes.id);

	const lanes: string[] = [];
	const latestPassByLane: Record<string, boolean> = {};
	for (const { lane, passed } of rows) {
		if (lane !== null && passed !== null && !(lane in latestPassByLane)) {
			lanes.push(lane);
			latestPassByLane[lane] = passed;
		}
	}
	const [summary] = rows;
	const total = summary?.total ?? 0;
	const passedCount = summary?.passedCount ?? 0;
	return {
		harnessVersionId,
		total,
		passedCount,
		failedCount: total - passedCount,
		latestScore: summary?.latestScore ?? null,
		latestCreatedAt: summary?.latestCreatedAt ?? null,
		lanes,
		latestPassByLane,
	};
}
