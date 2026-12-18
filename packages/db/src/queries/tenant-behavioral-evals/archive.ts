import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	tenantBehavioralEvalAssertionResults as results,
	tenantBehavioralEvalCaseAttempts as attempts,
	tenantBehavioralEvalCaseRuns as caseRuns,
	tenantBehavioralEvalRuns as runs,
} from "../../schema/tenant-behavioral-evals";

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
	const runTable = coreTable(db, runs);
	const caseTable = coreTable(db, caseRuns);
	const attemptTable = coreTable(db, attempts);
	const resultTable = coreTable(db, results);
	const [run] = await db
		.select({
			id: runTable.id,
			organizationId: runTable.organizationId,
			tediId: runTable.tediId,
			definitionId: runTable.definitionId,
			revisionId: runTable.revisionId,
			status: runTable.status,
			version: runTable.version,
			passed: runTable.passed,
			leaseToken: runTable.leaseToken,
			manifest: runTable.manifest,
			manifestDigest: runTable.manifestDigest,
		})
		.from(runTable)
		.where(
			and(
				eq(runTable.id, scope.runId),
				eq(runTable.organizationId, scope.organizationId),
			),
		)
		.limit(1);
	if (!run) return undefined;
	const cases = await db
		.select({
			id: caseTable.id,
			status: caseTable.status,
			drained: caseTable.drained,
			disposition: caseTable.disposition,
			executionReceipt: caseTable.executionReceipt,
		})
		.from(caseTable)
		.where(eq(caseTable.runId, scope.runId))
		.orderBy(caseTable.id);
	const caseIds = cases.map((row) => row.id);
	const attemptRows = caseIds.length
		? await db
				.select({
					id: attemptTable.id,
					executionReceipt: attemptTable.executionReceipt,
				})
				.from(attemptTable)
				// bound-params: a pinned eval revision has at most 20 cases.
				.where(inArray(attemptTable.caseRunId, caseIds))
				.orderBy(attemptTable.id)
		: [];
	const assertionRows = caseIds.length
		? await db
				.select({ id: resultTable.id, detail: resultTable.detail })
				.from(resultTable)
				// bound-params: a pinned eval revision has at most 20 cases.
				.where(inArray(resultTable.caseRunId, caseIds))
				.orderBy(resultTable.id)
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
	const table = coreTable(db, runs);
	const rows = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				eq(table.id, scope.runId),
				eq(table.organizationId, scope.organizationId),
				eq(table.status, "completed"),
				eq(table.version, snapshot.version),
				snapshot.manifestDigest === null
					? isNull(table.manifestDigest)
					: eq(table.manifestDigest, snapshot.manifestDigest),
				or(
					isNull(table.archiveBodySha256),
					eq(table.archiveBodySha256, pointer.archiveBodySha256),
				),
			),
		)
		.returning({ id: table.id });
	return rows.length === 1;
}
