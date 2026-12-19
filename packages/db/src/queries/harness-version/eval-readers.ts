import {
	DEFAULT_EVAL_LANE,
	type HarnessEvalSummary,
} from "@tedix/api-contract/schemas/harness-eval";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type HarnessEvalResultRow,
	harnessEvalResults,
} from "../../schema/harness-evaluations";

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
	const table = coreTable(db, harnessEvalResults);
	const conditions = [eq(table.orgId, options.organizationId)];
	if (options.resultId !== undefined) {
		conditions.push(eq(table.id, options.resultId));
	}
	if (options.harnessVersionId) {
		conditions.push(eq(table.harnessVersionId, options.harnessVersionId));
	}
	if (options.tediId) {
		conditions.push(eq(table.tediId, options.tediId));
	}
	const rows = await db
		.select({
			...getColumns(table),
			gates:
				sql`case when ${table.archiveBodySha256} is null then ${table.gates} end`
					.mapWith(table.gates)
					.as("gates"),
			metadata:
				sql`case when ${table.archiveBodySha256} is null then ${table.metadata} end`
					.mapWith(table.metadata)
					.as("metadata"),
		})
		.from(table)
		.where(and(...conditions))
		.orderBy(desc(table.createdAt))
		.limit(options.limit ?? 50);
	return rows;
}

/** Read the counts and latest results in one snapshot, returning at most one row per lane. */
export async function getEvalSummaryForVersion(
	db: DbQueryClient,
	harnessVersionId: string,
): Promise<HarnessEvalSummary> {
	const table = coreTable(db, harnessEvalResults);
	const version = eq(table.harnessVersionId, harnessVersionId);
	const lane = sql<string>`coalesce(nullif(${table.lane}, ''), ${DEFAULT_EVAL_LANE})`;
	const counts = db
		.select({
			total: sql`count(*)`.mapWith(Number).as("eval_total"),
			passedCount:
				sql`coalesce(sum(case when ${table.passed} then 1 else 0 end), 0)`
					.mapWith(Number)
					.as("eval_passed_count"),
		})
		.from(table)
		.where(version)
		.as("eval_counts");
	// Use the same tie-breaker for the overall latest result and each lane.
	const latest = db
		.select({
			score: table.score,
			createdAt: table.createdAt,
		})
		.from(table)
		.where(version)
		.orderBy(desc(table.createdAt), table.id)
		.limit(1)
		.as("latest_eval");
	const rankedLanes = db
		.select({
			lane: lane.as("eval_lane"),
			passed: table.passed,
			createdAt: table.createdAt,
			id: table.id,
			rank: sql<number>`row_number() over (partition by ${lane} order by ${table.createdAt} desc, ${table.id})`.as(
				"lane_rank",
			),
		})
		.from(table)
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
