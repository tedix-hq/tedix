import type {
	HarnessEvalResult,
	HarnessEvalRun,
	HarnessSubjectEvalResult,
	HarnessSubjectEvalRun,
} from "@tedix/api-contract/schemas/harness-eval";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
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
