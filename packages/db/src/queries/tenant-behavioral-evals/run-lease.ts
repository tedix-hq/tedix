import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { tenantBehavioralEvalRuns as runs } from "../../schema/tenant-behavioral-evals";

export async function acquireTenantBehavioralEvalRunLease(
	db: DbQueryClient,
	organizationId: string,
	runId: string,
	token: string,
	expectedVersion: number,
	now = new Date(),
	leaseMs = 60_000,
) {
	const iso = now.toISOString(),
		until = new Date(
			now.getTime() + Math.min(60_000, Math.max(1, leaseMs)),
		).toISOString();
	const rows = await db
		.update(runs)
		.set({
			leaseToken: token,
			leaseUntil: until,
			status: "running",
			version: sql`${runs.version} + 1`,
			updatedAt: iso,
		})
		.where(
			and(
				eq(runs.id, runId),
				eq(runs.organizationId, organizationId),
				eq(runs.version, expectedVersion),
				inArray(runs.status, ["pending", "running"]),
				or(
					isNull(runs.leaseUntil),
					lte(runs.leaseUntil, iso),
					eq(runs.leaseToken, token),
				),
			),
		)
		.returning({ version: runs.version });
	return rows[0]?.version;
}

export async function releaseTenantBehavioralEvalRunLease(
	db: DbQueryClient,
	runId: string,
	token: string,
) {
	await db
		.update(runs)
		.set({ leaseToken: null, leaseUntil: null })
		.where(and(eq(runs.id, runId), eq(runs.leaseToken, token)));
}

export async function recordTenantBehavioralEvalAdvanceError(
	db: DbQueryClient,
	input: {
		runId: string;
		organizationId: string;
		token: string;
		leaseVersion: number;
		phase: "dispatch" | "evidence" | "assertion";
		category: "timeout" | "unavailable" | "conflict" | "incomplete" | "unknown";
		retryable: boolean;
	},
) {
	const now = new Date().toISOString();
	const rows = await db
		.update(runs)
		.set({
			lastAdvanceError: input.category,
			lastAdvanceErrorPhase: input.phase,
			lastAdvanceErrorRetryable: input.retryable,
			updatedAt: now,
		})
		.where(
			and(
				eq(runs.id, input.runId),
				eq(runs.organizationId, input.organizationId),
				eq(runs.leaseToken, input.token),
				eq(runs.version, input.leaseVersion),
				gt(runs.leaseUntil, now),
			),
		)
		.returning({ id: runs.id });
	return rows.length === 1;
}

export async function finishTenantBehavioralEvalRun(
	db: DbQueryClient,
	runId: string,
	token: string,
	version: number,
	passed: boolean,
) {
	const nowIso = new Date().toISOString();
	const rows = await db
		.update(runs)
		.set({
			status: "completed",
			passed,
			leaseToken: null,
			leaseUntil: null,
			version: sql`${runs.version} + 1`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(runs.id, runId),
				eq(runs.leaseToken, token),
				eq(runs.version, version),
				gt(runs.leaseUntil, nowIso),
			),
		)
		.returning({ id: runs.id });
	return rows.length === 1;
}
