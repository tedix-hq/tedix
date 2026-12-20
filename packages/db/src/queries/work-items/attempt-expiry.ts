import { and, asc, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	budgetSettlementValues,
	buildAttemptExpiryStatements,
	priceExpiringSample,
	priceTimedOutAttempt,
	selectTimedOutAttempt,
	unstartedOverdueCheckAttempt,
	type RunnerSamplePricer,
} from "./attempt-expiry-statements";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

// Keep the existing attempt-expiry package subpath compatible.
export {
	budgetSettlementValues,
	buildAttemptExpiryStatements,
	priceTimedOutAttempt,
	selectTimedOutAttempt,
	unstartedOverdueCheckAttempt,
	type RunnerSamplePricer,
};

export interface SweepElapsedWorkAttemptsResult {
	/** Timed-out attempts observed in this bounded pass. */
	observed: number;
	/** Attempts this pass moved to a terminal `expired` state. */
	expired: number;
	/** Attempts a concurrent writer had already retired. */
	skipped: number;
}

/**
 * Retire every Attempt whose lease has elapsed, without a fresh admission.
 *
 * An elapsed lease is normally reaped by the NEXT admitted `work start`, which
 * expires it and acquires a new fence in one batch. That path works, but it is
 * only reachable when the Work Item can be admitted at all: an item whose
 * operational purpose exception has expired fails admission on the purpose gate
 * BEFORE the reaping runs, so its dead lease is never retired, its capacity and
 * budget stay reserved against real envelopes, and `uniq_work_attempt_active`
 * keeps holding a slot for an executor that no longer exists. That is a
 * permanent strand: nothing in the admission path can ever clear it.
 *
 * This sweep decouples retirement from admission. It is scoped by lease, not by
 * org or item, so it needs no tenant context and no readiness evaluation, and
 * it reads through `idx_work_attempt_expiry` — an index that existed for this
 * job and had no user. It is bounded per pass and safe to run on any cadence:
 * re-running finds nothing because every retired Attempt has left the active
 * states its candidate query selects.
 */
export async function sweepElapsedWorkAttempts(
	db: DbQueryClient,
	options: {
		now?: string;
		limit?: number;
		dueIds?: string[];
		/** Written in the expiry statement itself. */
		priceRunnerSample?: RunnerSamplePricer;
	} = {},
): Promise<SweepElapsedWorkAttemptsResult> {
	const at = options.now ?? new Date().toISOString();
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 200);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const candidates = await db
		.select({
			id: workAttempts.id,
			admissionId: workAttempts.admissionId,
			orgId: workAttempts.orgId,
			workItemId: workAttempts.workItemId,
			expiresAt: workAttempts.expiresAt,
			version: workAttempts.version,
			metadata: workAttempts.metadata,
		})
		.from(workAttempts)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				options.dueIds
					? anyIds(db, workAttempts.id, options.dueIds)
					: undefined,
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${workAttempts.expiresAt} IS NOT NULL AND ${workAttempts.expiresAt} <= ${at}`,
			),
		)
		.orderBy(asc(workAttempts.expiresAt), asc(workAttempts.id))
		.limit(limit);
	const result: SweepElapsedWorkAttemptsResult = {
		observed: candidates.length,
		expired: 0,
		skipped: 0,
	};
	for (const { metadata, ...candidate } of candidates) {
		const runnerMetrics = await priceExpiringSample(
			{ id: candidate.id, orgId: candidate.orgId, metadata },
			options.priceRunnerSample,
		);
		// One batch per Attempt: D1 batches are the transaction primitive, and an
		// Attempt's own retirement must be all-or-nothing. Retiring several in one
		// batch would need a per-row event id, which SQL cannot mint uniquely here.
		const [expiredRows] = await db.batch(
			buildAttemptExpiryStatements(db, {
				timedOut: candidate,
				at,
				reapedBy: "sweeper",
				...(runnerMetrics && { runnerMetrics }),
			}),
		);
		if (expiredRows.length > 0) result.expired += 1;
		else result.skipped += 1;
	}
	return result;
}
