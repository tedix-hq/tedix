import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	tenantBehavioralEvalAssertionResults as results,
	tenantBehavioralEvalCaseAttempts as attempts,
	tenantBehavioralEvalCaseRuns as caseRuns,
	tenantBehavioralEvalRuns as runs,
} from "../../schema-pg/tables/evaluations";

type RunArchiveScope = { organizationId: string; runId: string };

/**
 * The completed run family as stored: the run manifest, each case run and
 * sealed attempt's execution receipt, and each assertion's detail. A completed
 * run holds no lease, so no child row can change after this read.
 */
export async function getTenantBehavioralEvalRunFamilyForArchive(
	db: DbQueryClient,
	scope: RunArchiveScope,
) {
	const [run] = await db
		.select({
			id: runs.id,
			organizationId: runs.organizationId,
			tediId: runs.tediId,
			definitionId: runs.definitionId,
			revisionId: runs.revisionId,
			status: runs.status,
			version: runs.version,
			passed: runs.passed,
			leaseToken: runs.leaseToken,
			manifest: runs.manifest,
			manifestDigest: runs.manifestDigest,
		})
		.from(runs)
		.where(
			and(
				eq(runs.id, scope.runId),
				eq(runs.organizationId, scope.organizationId),
			),
		)
		.limit(1);
	if (!run) return undefined;
	const cases = await db
		.select({
			id: caseRuns.id,
			status: caseRuns.status,
			drained: caseRuns.drained,
			disposition: caseRuns.disposition,
			executionReceipt: caseRuns.executionReceipt,
		})
		.from(caseRuns)
		.where(eq(caseRuns.runId, scope.runId))
		.orderBy(caseRuns.id);
	const caseIds = cases.map((row) => row.id);
	const attemptRows = caseIds.length
		? await db
				.select({
					id: attempts.id,
					executionReceipt: attempts.executionReceipt,
				})
				.from(attempts)
				// bound-params: a pinned eval revision has at most 20 cases.
				.where(inArray(attempts.caseRunId, caseIds))
				.orderBy(attempts.id)
		: [];
	const assertionRows = caseIds.length
		? await db
				.select({ id: results.id, detail: results.detail })
				.from(results)
				// bound-params: a pinned eval revision has at most 20 cases.
				.where(inArray(results.caseRunId, caseIds))
				.orderBy(results.id)
		: [];
	return {
		run,
		caseRuns: cases,
		caseAttempts: attemptRows,
		assertionResults: assertionRows,
	};
}

/** Publish the pointer only while the run is still the completed run that was read. */
export async function publishTenantBehavioralEvalRunArchive(
	db: DbQueryClient,
	scope: RunArchiveScope,
	snapshot: { version: number; manifestDigest: string | null },
	pointer: { archiveBodySha256: string; archiveBodyBytes: number },
) {
	const rows = await db
		.update(runs)
		.set(pointer)
		.where(
			and(
				eq(runs.id, scope.runId),
				eq(runs.organizationId, scope.organizationId),
				eq(runs.status, "completed"),
				eq(runs.version, snapshot.version),
				snapshot.manifestDigest === null
					? isNull(runs.manifestDigest)
					: eq(runs.manifestDigest, snapshot.manifestDigest),
				or(
					isNull(runs.archiveBodySha256),
					eq(runs.archiveBodySha256, pointer.archiveBodySha256),
				),
			),
		)
		.returning({ id: runs.id });
	return rows.length === 1;
}
