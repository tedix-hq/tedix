import type {
	HarnessEvalResult,
	HarnessEvalRun,
	HarnessEvalSummary,
	HarnessSubjectEvalResult,
	HarnessSubjectEvalRun,
} from "@tedix/api-contract/schemas/harness-version";
import { DEFAULT_EVAL_LANE } from "@tedix/api-contract/schemas/harness-version";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, desc, eq, getColumns, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type HarnessEvalResultRow,
	type HarnessEvalRunRow,
	type HarnessSubjectEvalResultRow,
	harnessEvalResults,
	harnessEvalRuns,
	harnessVersions,
	harnessSubjectEvalResults,
	harnessSubjectEvalRuns,
} from "../../schema/harness-versions";
import { tedis } from "../../schema/tedis";
import { optionalJsonObject } from "./persistence-json";
import type { HarnessSubjectRef } from "./subjects";
import { effectiveKernelEvalRows } from "./effective-kernel-evals";

// Core Postgres stores these columns as jsonb, which reorders object keys, so
// compare key-order-insensitively or every write reads back as a conflict.
function sameJson(left: unknown, right: unknown): boolean {
	return stableStringify(left ?? null) === stableStringify(right ?? null);
}

/**
 * Roll an ordered (newest-first) list of eval results for ONE harness version
 * into the `HarnessEvalSummary` shape the promotion gate reads. Pure — exported
 * so it can be unit-tested without D1. Lanes with a null/empty `lane` collapse
 * to `DEFAULT_EVAL_LANE`. `latestPassByLane` reflects the most recent eval per
 * lane (input MUST be sorted newest-first).
 */
export function summarizeEvalResults(
	harnessVersionId: string,
	resultsNewestFirst: readonly Pick<
		HarnessEvalResultRow,
		"passed" | "lane" | "score" | "createdAt"
	>[],
): HarnessEvalSummary {
	let passedCount = 0;
	let failedCount = 0;
	const lanes: string[] = [];
	const latestPassByLane: Record<string, boolean> = {};

	for (const r of resultsNewestFirst) {
		if (r.passed) passedCount++;
		else failedCount++;
		const lane = r.lane && r.lane.length > 0 ? r.lane : DEFAULT_EVAL_LANE;
		if (!(lane in latestPassByLane)) {
			// First time we see a lane (newest-first) is its latest eval.
			latestPassByLane[lane] = r.passed;
			lanes.push(lane);
		}
	}

	const latest = resultsNewestFirst[0];
	return {
		harnessVersionId,
		total: resultsNewestFirst.length,
		passedCount,
		failedCount,
		latestScore: latest ? latest.score : null,
		latestCreatedAt: latest ? latest.createdAt : null,
		lanes,
		latestPassByLane,
	};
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
	const conditions = [
		or(eq(table.orgId, options.organizationId), isNull(table.orgId)),
	];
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

/**
 * Aggregate the full eval ledger for one harness version into a
 * `HarnessEvalSummary` (the shape `evalGateForCertification` reads). Pulls all
 * results for the version newest-first, then folds via `summarizeEvalResults`.
 */
export async function getEvalSummaryForVersion(
	db: DbQueryClient,
	harnessVersionId: string,
): Promise<HarnessEvalSummary> {
	const table = coreTable(db, harnessEvalResults);
	const rows = await db
		.select({
			passed: table.passed,
			lane: table.lane,
			score: table.score,
			createdAt: table.createdAt,
		})
		.from(table)
		.where(eq(table.harnessVersionId, harnessVersionId))
		.orderBy(desc(table.createdAt));
	return summarizeEvalResults(harnessVersionId, rows);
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
		tedi.organizationId !== (result.orgId ?? null) ||
		version.tediId !== result.tediId ||
		(version.orgId !== null && version.orgId !== (result.orgId ?? null))
	) {
		return false;
	}
	await db
		.insert(table)
		.values({
			id: result.id,
			harnessVersionId: result.harnessVersionId,
			tediId: result.tediId,
			orgId: result.orgId ?? null,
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
		persisted.orgId === (result.orgId ?? null) &&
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
		tedi.organizationId !== (run.orgId ?? null) ||
		version.tediId !== run.tediId ||
		(version.orgId !== null && version.orgId !== (run.orgId ?? null))
	) {
		return false;
	}
	await db
		.insert(harnessEvalRuns)
		.values({
			id: run.id,
			harnessVersionId: run.harnessVersionId,
			tediId: run.tediId,
			orgId: run.orgId ?? null,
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
		persisted.orgId === (run.orgId ?? null) &&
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

export interface ListSubjectEvalResultsOptions extends HarnessSubjectRef {
	harnessVersionId?: string;
	limit?: number;
}

/**
 * Subject eval results filtered by subject key and optionally harness version,
 * newest first.
 */
export async function listSubjectEvalResults(
	db: DbClient,
	options: ListSubjectEvalResultsOptions,
): Promise<HarnessSubjectEvalResultRow[]> {
	const conditions = [
		eq(harnessSubjectEvalResults.subjectKind, options.subjectKind),
		eq(harnessSubjectEvalResults.subjectId, options.subjectId),
	];
	if (options.harnessVersionId) {
		conditions.push(
			eq(harnessSubjectEvalResults.harnessVersionId, options.harnessVersionId),
		);
	}
	const limit = options.limit ?? 200;
	const rows = await db
		.select()
		.from(harnessSubjectEvalResults)
		.where(and(...conditions))
		.orderBy(
			desc(harnessSubjectEvalResults.createdAt),
			desc(harnessSubjectEvalResults.id),
		)
		.limit(options.subjectKind === "kernel" ? limit * 2 : limit);
	return options.subjectKind === "kernel"
		? effectiveKernelEvalRows(rows, limit)
		: rows;
}
