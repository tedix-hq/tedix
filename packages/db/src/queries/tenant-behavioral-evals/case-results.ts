import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	tenantBehavioralEvalAssertionResults as results,
	tenantBehavioralEvalCaseAttempts as attempts,
	tenantBehavioralEvalCaseRuns as caseRuns,
	tenantBehavioralEvalRuns as runs,
} from "../../schema/tenant-behavioral-evals";

const liveLease = (
	runId: string,
	token: string,
	version: number,
	nowIso: string,
) =>
	sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${runId} AND ${runs.leaseToken} = ${token} AND ${runs.version} = ${version} AND ${runs.leaseUntil} > ${nowIso})`;

export async function updateTenantBehavioralEvalCaseRun(
	db: DbQueryClient,
	input: {
		id: string;
		runId: string;
		leaseToken: string;
		leaseVersion: number;
		patch: Partial<typeof caseRuns.$inferInsert>;
	},
) {
	const nowIso = new Date().toISOString();
	const rows = await db
		.update(caseRuns)
		.set({ ...input.patch, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(caseRuns.id, input.id),
				eq(caseRuns.runId, input.runId),
				liveLease(input.runId, input.leaseToken, input.leaseVersion, nowIso),
			),
		)
		.returning({ id: caseRuns.id });
	return rows.length === 1;
}

/** A transient advance error must never downgrade a terminal, sealed case. */
export async function markTenantBehavioralEvalCaseAdvanceError(
	db: DbQueryClient,
	input: {
		caseRunId: string;
		runId: string;
		leaseToken: string;
		leaseVersion: number;
		category: string;
	},
) {
	const now = new Date().toISOString();
	const rows = await db
		.update(caseRuns)
		.set({
			disposition: "unresolved",
			error: input.category,
			updatedAt: now,
		})
		.where(
			and(
				eq(caseRuns.id, input.caseRunId),
				eq(caseRuns.runId, input.runId),
				inArray(caseRuns.status, ["pending", "enqueued", "streaming"]),
				liveLease(input.runId, input.leaseToken, input.leaseVersion, now),
				sql`NOT EXISTS (SELECT 1 FROM ${attempts} WHERE ${attempts.caseRunId} = ${input.caseRunId} AND ${attempts.attemptNumber} = ${caseRuns.attemptNumber})`,
			),
		)
		.returning({ id: caseRuns.id });
	return rows.length === 1;
}

/** Seal one terminal attempt from the fenced logical case row. Never updates a seal. */
export async function appendTenantBehavioralEvalCaseAttempt(
	db: DbQueryClient,
	input: {
		caseRunId: string;
		runId: string;
		attemptNumber: number;
		leaseToken: string;
		leaseVersion: number;
	},
) {
	const now = new Date().toISOString();
	const id = `${input.caseRunId}:${input.attemptNumber}`;
	const inserted = await db
		.insert(attempts)
		.select(
			db
				.select({
					id: sql<string>`${id}`.as("id"),
					caseRunId: caseRuns.id,
					attemptNumber: caseRuns.attemptNumber,
					homeRunId: caseRuns.homeRunId,
					status: sql<"completed" | "failed">`${caseRuns.status}`.as("status"),
					disposition: sql<
						"passed" | "failed" | "unresolved" | "void"
					>`${caseRuns.disposition}`.as("disposition"),
					error: caseRuns.error,
					eventCursor: caseRuns.eventCursor,
					terminalStatus: caseRuns.terminalStatus,
					selectedRoute: caseRuns.selectedRoute,
					effectsSuppressed: caseRuns.effectsSuppressed,
					executionReceipt: caseRuns.executionReceipt,
					recordedAt: sql<string>`${now}`.as("recorded_at"),
				})
				.from(caseRuns)
				.where(
					and(
						eq(caseRuns.id, input.caseRunId),
						eq(caseRuns.runId, input.runId),
						eq(caseRuns.attemptNumber, input.attemptNumber),
						inArray(caseRuns.status, ["completed", "failed"]),
						eq(caseRuns.drained, true),
						sql`${caseRuns.disposition} IS NOT NULL`,
						liveLease(input.runId, input.leaseToken, input.leaseVersion, now),
					),
				),
		)
		.onConflictDoNothing()
		.returning({ id: attempts.id });
	if (inserted.length === 1) return true;
	const [existing] = await db
		.select({ id: attempts.id })
		.from(attempts)
		.where(
			and(
				eq(attempts.id, id),
				eq(attempts.caseRunId, input.caseRunId),
				eq(attempts.attemptNumber, input.attemptNumber),
			),
		)
		.limit(1);
	return existing !== undefined;
}

/** Reserve a new Home identity before dispatch, only for a sealed stalled attempt. */
export async function reserveTenantBehavioralEvalRetry(
	db: DbQueryClient,
	input: {
		caseRunId: string;
		runId: string;
		expectedAttemptNumber: number;
		expectedHomeRunId: string;
		newHomeRunId: string;
		leaseToken: string;
		leaseVersion: number;
	},
) {
	if (input.expectedAttemptNumber >= 3) return false;
	const now = new Date().toISOString();
	const rows = await db
		.update(caseRuns)
		.set({
			attemptNumber: input.expectedAttemptNumber + 1,
			homeRunId: input.newHomeRunId,
			status: "pending",
			eventCursor: 0,
			sawClosed: false,
			drained: false,
			terminalStatus: null,
			selectedRoute: null,
			effectsSuppressed: null,
			error: null,
			disposition: null,
			executionReceipt: null,
			updatedAt: now,
		})
		.where(
			and(
				eq(caseRuns.id, input.caseRunId),
				eq(caseRuns.runId, input.runId),
				eq(caseRuns.attemptNumber, input.expectedAttemptNumber),
				sql`${caseRuns.attemptNumber} < 3`,
				eq(caseRuns.homeRunId, input.expectedHomeRunId),
				eq(caseRuns.status, "failed"),
				eq(caseRuns.drained, true),
				eq(caseRuns.disposition, "unresolved"),
				inArray(caseRuns.error, ["mark_stalled", "model_unavailable"]),
				liveLease(input.runId, input.leaseToken, input.leaseVersion, now),
				sql`EXISTS (SELECT 1 FROM ${attempts} WHERE ${attempts.caseRunId} = ${input.caseRunId} AND ${attempts.attemptNumber} = ${input.expectedAttemptNumber} AND ${attempts.homeRunId} = ${input.expectedHomeRunId})`,
				sql`NOT EXISTS (SELECT 1 FROM ${results} WHERE ${results.caseRunId} = ${input.caseRunId})`,
			),
		)
		.returning({ id: caseRuns.id });
	return rows.length === 1;
}

export async function writeTenantBehavioralEvalAssertionResults(
	db: DbQueryClient,
	input: {
		runId: string;
		token: string;
		leaseVersion: number;
		values: (typeof results.$inferInsert)[];
	},
) {
	const nowIso = new Date().toISOString();
	for (const value of input.values) {
		const inserted = await db
			.insert(results)
			.select(
				db
					.select({
						id: sql`${value.id}`.as("id"),
						caseRunId: sql`${value.caseRunId}`.as("case_run_id"),
						assertionIndex: sql`${value.assertionIndex}`.as("assertion_index"),
						type: sql`${value.type}`.as("type"),
						passed: sql`${value.passed ? 1 : 0}`.as("passed"),
						severity: sql`${value.severity ?? "gate"}`.as("severity"),
						disposition:
							sql`${value.disposition ?? (value.passed ? "passed" : "failed")}`.as(
								"disposition",
							),
						detail: sql`${value.detail}`.as("detail"),
						createdAt: sql`${value.createdAt ?? new Date().toISOString()}`.as(
							"created_at",
						),
					})
					.from(runs)
					.innerJoin(
						caseRuns,
						and(eq(caseRuns.id, value.caseRunId), eq(caseRuns.runId, runs.id)),
					)
					.where(
						and(
							eq(runs.id, input.runId),
							eq(runs.leaseToken, input.token),
							eq(runs.version, input.leaseVersion),
							gt(runs.leaseUntil, nowIso),
						),
					),
			)
			.onConflictDoNothing()
			.returning({ id: results.id });
		if (inserted.length === 0) {
			const [existing] = await db
				.select({
					id: results.id,
					type: results.type,
					passed: results.passed,
					severity: results.severity,
					disposition: results.disposition,
					detail: results.detail,
				})
				.from(results)
				.innerJoin(caseRuns, eq(caseRuns.id, results.caseRunId))
				.innerJoin(runs, eq(runs.id, caseRuns.runId))
				.where(
					and(
						eq(results.caseRunId, value.caseRunId),
						eq(results.assertionIndex, value.assertionIndex),
						eq(caseRuns.runId, input.runId),
						eq(runs.leaseToken, input.token),
						eq(runs.version, input.leaseVersion),
						gt(runs.leaseUntil, nowIso),
					),
				)
				.limit(1);
			if (
				!existing ||
				existing.type !== value.type ||
				existing.passed !== value.passed ||
				existing.severity !== (value.severity ?? "gate") ||
				(existing.disposition ?? (existing.passed ? "passed" : "failed")) !==
					(value.disposition ?? (value.passed ? "passed" : "failed")) ||
				existing.detail !== value.detail
			)
				return false;
		}
	}
	return true;
}
