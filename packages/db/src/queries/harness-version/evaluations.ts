import {
	DEFAULT_EVAL_LANE,
	type HarnessEvalResult,
	type HarnessEvalRun,
	type HarnessEvalSummary,
	type HarnessSubjectEvalResult,
	type HarnessSubjectEvalRun,
} from "@tedix/api-contract/schemas/harness-eval";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, desc, eq, getColumns, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type HarnessEvalResultRow,
	type HarnessEvalRunRow,
	harnessEvalResults,
	harnessEvalRuns,
	harnessSubjectEvalResults,
	harnessSubjectEvalRuns,
} from "../../schema/harness-evaluations";
import { harnessVersions } from "../../schema/harness-versions";
import { tedis } from "../../schema/tedis";
import { optionalJsonObject } from "./persistence-json";

// Core Postgres stores these columns as jsonb, which reorders object keys, so
// compare key-order-insensitively or every write reads back as a conflict.
function sameJson(left: unknown, right: unknown): boolean {
	return stableStringify(left ?? null) === stableStringify(right ?? null);
}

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

type EvalResultArchiveScope = {
	organizationId: string;
	tediId: string;
	resultId: string;
};

function evalResultArchiveScope(
	table: typeof harnessEvalResults,
	scope: EvalResultArchiveScope,
) {
	return and(
		eq(table.id, scope.resultId),
		eq(table.tediId, scope.tediId),
		eq(table.orgId, scope.organizationId),
	);
}

// Use the database's own text representation for the compare-and-set. SQLite
// stores JSON as text, while core Postgres stores it as jsonb.
function archiveGatesText(table: typeof harnessEvalResults) {
	return sql<string | null>`cast(${table.gates} as text)`;
}

function archiveMetadataText(table: typeof harnessEvalResults) {
	return sql<string | null>`cast(${table.metadata} as text)`;
}

export async function getEvalResultForArchive(
	db: DbQueryClient,
	scope: EvalResultArchiveScope,
) {
	const table = coreTable(db, harnessEvalResults);
	return (
		await db
			.select({
				harnessVersionId: table.harnessVersionId,
				gates: archiveGatesText(table).as("archive_gates_text"),
				metadata: archiveMetadataText(table).as("archive_metadata_text"),
			})
			.from(table)
			.where(evalResultArchiveScope(table, scope))
			.limit(1)
	)[0];
}

export async function publishEvalResultArchive(
	db: DbQueryClient,
	scope: EvalResultArchiveScope,
	snapshot: NonNullable<Awaited<ReturnType<typeof getEvalResultForArchive>>>,
	pointer: Pick<HarnessEvalResultRow, "archiveBodySha256" | "archiveBodyBytes">,
) {
	const table = coreTable(db, harnessEvalResults);
	const matches = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				evalResultArchiveScope(table, scope),
				eq(table.harnessVersionId, snapshot.harnessVersionId),
				sql`${archiveGatesText(table)} is not distinct from ${snapshot.gates}`,
				sql`${archiveMetadataText(table)} is not distinct from ${snapshot.metadata}`,
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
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

/**
 * Insert one eval result. Conflict-do-nothing on `id` so a retried emission
 * (the eval runner emits via durable retries) is idempotent. Callers pass a
 * stable `id` (e.g. `her_{harnessVersionId}_{lane}_{runId}`). A retry stamps a
 * new `createdAt`, so the read-back match ignores it; changed content still
 * conflicts.
 */
export async function recordEvalResult(
	db: DbQueryClient,
	result: HarnessEvalResult,
): Promise<boolean> {
	const table = coreTable(db, harnessEvalResults);
	const versionTable = coreTable(db, harnessVersions);
	const tediTable = coreTable(db, tedis);
	const version = (
		await db
			.select({
				id: versionTable.id,
				tediId: versionTable.tediId,
				orgId: versionTable.orgId,
			})
			.from(versionTable)
			.where(eq(versionTable.id, result.harnessVersionId))
			.limit(1)
	)[0];
	const tedi = (
		await db
			.select({ organizationId: tediTable.organizationId })
			.from(tediTable)
			.where(eq(tediTable.id, result.tediId))
			.limit(1)
	)[0];
	if (
		!version ||
		!tedi ||
		tedi.organizationId !== result.orgId ||
		version.tediId !== result.tediId ||
		version.orgId !== result.orgId
	) {
		return false;
	}
	await db
		.insert(table)
		.values({
			id: result.id,
			harnessVersionId: result.harnessVersionId,
			tediId: result.tediId,
			orgId: result.orgId,
			score: result.score,
			gates: result.gates ?? {},
			passed: result.passed,
			lane: result.lane ?? null,
			taskSetId: result.taskSetId ?? null,
			metadata:
				optionalJsonObject(result.metadata, "harness_eval_results.metadata") ??
				null,
			createdAt: result.createdAt,
		})
		.onConflictDoNothing({ target: table.id });
	const expectedMetadata =
		optionalJsonObject(result.metadata, "harness_eval_results.metadata") ??
		null;
	const persisted = (
		await db.select().from(table).where(eq(table.id, result.id)).limit(1)
	)[0];
	return (
		persisted?.harnessVersionId === result.harnessVersionId &&
		persisted.tediId === result.tediId &&
		persisted.orgId === result.orgId &&
		persisted.score === result.score &&
		sameJson(persisted.gates, result.gates ?? {}) &&
		persisted.passed === result.passed &&
		persisted.lane === (result.lane ?? null) &&
		persisted.taskSetId === (result.taskSetId ?? null) &&
		sameJson(persisted.metadata, expectedMetadata)
	);
}

// ============================================================================
// Eval runs (grouping) + promotion workflow
// ============================================================================

/** Insert an eval run. Conflict-do-nothing on PK so a retried record is idempotent. */
export async function recordEvalRun(
	db: DbClient,
	run: HarnessEvalRun,
): Promise<boolean> {
	const version = (
		await db
			.select({
				id: harnessVersions.id,
				tediId: harnessVersions.tediId,
				orgId: harnessVersions.orgId,
			})
			.from(harnessVersions)
			.where(eq(harnessVersions.id, run.harnessVersionId))
			.limit(1)
	)[0];
	const tedi = (
		await db
			.select({ organizationId: tedis.organizationId })
			.from(tedis)
			.where(eq(tedis.id, run.tediId))
			.limit(1)
	)[0];
	if (
		!version ||
		!tedi ||
		tedi.organizationId !== run.orgId ||
		version.tediId !== run.tediId ||
		version.orgId !== run.orgId
	) {
		return false;
	}
	await db
		.insert(harnessEvalRuns)
		.values({
			id: run.id,
			harnessVersionId: run.harnessVersionId,
			tediId: run.tediId,
			orgId: run.orgId,
			lane: run.lane,
			taskSetId: run.taskSetId,
			total: run.total,
			passed: run.passed,
			failed: run.failed,
			meanScore: run.meanScore,
			eligible: run.eligible,
			report: run.report ?? null,
			metadata:
				optionalJsonObject(run.metadata, "harness_eval_runs.metadata") ?? null,
			createdAt: run.createdAt,
		})
		.onConflictDoNothing({ target: harnessEvalRuns.id });
	const expectedMetadata =
		optionalJsonObject(run.metadata, "harness_eval_runs.metadata") ?? null;
	const persisted = (
		await db
			.select()
			.from(harnessEvalRuns)
			.where(eq(harnessEvalRuns.id, run.id))
			.limit(1)
	)[0];
	return (
		persisted?.harnessVersionId === run.harnessVersionId &&
		persisted.tediId === run.tediId &&
		persisted.orgId === run.orgId &&
		persisted.lane === run.lane &&
		persisted.taskSetId === run.taskSetId &&
		persisted.total === run.total &&
		persisted.passed === run.passed &&
		persisted.failed === run.failed &&
		persisted.meanScore === run.meanScore &&
		persisted.eligible === run.eligible &&
		sameJson(persisted.report, run.report ?? null) &&
		sameJson(persisted.metadata, expectedMetadata)
	);
}

/** Eval runs for one tedi, newest first, optionally filtered by version. */
export async function listEvalRuns(
	db: DbClient,
	input: { tediId: string; harnessVersionId?: string; limit?: number },
): Promise<HarnessEvalRunRow[]> {
	const where = input.harnessVersionId
		? and(
				eq(harnessEvalRuns.tediId, input.tediId),
				eq(harnessEvalRuns.harnessVersionId, input.harnessVersionId),
			)
		: eq(harnessEvalRuns.tediId, input.tediId);
	const rows = await db
		.select()
		.from(harnessEvalRuns)
		.where(where)
		.orderBy(desc(harnessEvalRuns.createdAt))
		.limit(input.limit ?? 50);
	return rows;
}
// ============================================================================
// Subject-keyed eval results + runs (kernel / non-tedi actors)
// ============================================================================

/**
 * Insert one subject eval result. Conflict-do-nothing on `id` so a retried
 * emission is idempotent. Callers pass a stable id like `kser:{harnessVersionId}:{runId}`.
 */
export async function recordSubjectEvalResult(
	db: DbClient,
	result: HarnessSubjectEvalResult,
): Promise<void> {
	await db
		.insert(harnessSubjectEvalResults)
		.values({
			id: result.id,
			subjectKind: result.subjectKind,
			subjectId: result.subjectId,
			tediId: result.tediId ?? null,
			orgId: result.orgId ?? null,
			harnessVersionId: result.harnessVersionId,
			score: result.score,
			gates: result.gates ?? {},
			passed: result.passed,
			lane: result.lane ?? null,
			taskSetId: result.taskSetId ?? null,
			metadata:
				optionalJsonObject(
					result.metadata,
					"harness_subject_eval_results.metadata",
				) ?? null,
			createdAt: result.createdAt,
		})
		.onConflictDoNothing({ target: harnessSubjectEvalResults.id });
}

/** Insert one subject eval run and reject a retry whose immutable payload changed. */
export async function recordSubjectEvalRun(
	db: DbClient,
	run: HarnessSubjectEvalRun,
): Promise<boolean> {
	await db
		.insert(harnessSubjectEvalRuns)
		.values({
			id: run.id,
			subjectKind: run.subjectKind,
			subjectId: run.subjectId,
			tediId: run.tediId ?? null,
			orgId: run.orgId ?? null,
			harnessVersionId: run.harnessVersionId,
			lane: run.lane,
			taskSetId: run.taskSetId,
			total: run.total,
			passed: run.passed,
			failed: run.failed,
			meanScore: run.meanScore,
			eligible: run.eligible,
			report: run.report ?? null,
			metadata:
				optionalJsonObject(
					run.metadata,
					"harness_subject_eval_runs.metadata",
				) ?? null,
			createdAt: run.createdAt,
		})
		.onConflictDoNothing({ target: harnessSubjectEvalRuns.id });
	const expectedMetadata =
		optionalJsonObject(run.metadata, "harness_subject_eval_runs.metadata") ??
		null;
	const persisted = (
		await db
			.select()
			.from(harnessSubjectEvalRuns)
			.where(eq(harnessSubjectEvalRuns.id, run.id))
			.limit(1)
	)[0];
	return (
		persisted?.subjectKind === run.subjectKind &&
		persisted.subjectId === run.subjectId &&
		persisted.tediId === (run.tediId ?? null) &&
		persisted.orgId === (run.orgId ?? null) &&
		persisted.harnessVersionId === run.harnessVersionId &&
		persisted.lane === run.lane &&
		persisted.taskSetId === run.taskSetId &&
		persisted.total === run.total &&
		persisted.passed === run.passed &&
		persisted.failed === run.failed &&
		persisted.meanScore === run.meanScore &&
		persisted.eligible === run.eligible &&
		sameJson(persisted.report, run.report ?? null) &&
		sameJson(persisted.metadata, expectedMetadata) &&
		persisted.createdAt === run.createdAt
	);
}
