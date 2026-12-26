import type { DbClient } from "@tedix/db/client";
import {
	type OrphanRunCandidate as DbOrphanRunCandidate,
	findOrphanRuns as findOrphanRunsQuery,
	insertOrphanTerminalEvent,
} from "@tedix/db/queries/tedi-orphan-runs";
import { settleSubmission } from "@tedix/db/queries/runtime-submissions/settlement";
import type { RunTerminalReason } from "@tedix/api-contract/schemas/cognitive-runtime-terminal";
import { runtimeEventId } from "@tedix/api-contract/utils/runtime-events";

/**
 * Orphan-run sweep.
 *
 * A "run" is orphaned when:
 *   - `run.started` was written more than `orphanAgeMinutes` minutes ago
 *   - no terminator (`run.completed` / `run.failed` / `run.canceled`) exists
 *     for the same `(tediId, runId)`
 *   - no PROGRESS event — `message.delta`, `tool.started` / `tool.completed`
 *     / `tool.failed`, the T1.1 `message.progress` heartbeat, or a
 *     `step.completed` / `step.retry` marker — was written for the same
 *     `(tediId, runId)` in the last `activityWindowMinutes` minutes. Checking
 *     `message.delta` alone would false-seal a turn in a long SILENT tool call
 *     (it emits `tool.*` but no assistant text), so the real `run.completed`
 *     would then be blocked by the terminal dedup. The heartbeat/step kinds
 *     mean LIVENESS (not wall-clock) gates the sweep: a workflow turn mid
 *     deploy-recovery retry (`step.retry`) or a long streaming round with
 *     progress heartbeats is never sealed while it is demonstrably alive.
 *   - the run is NOT parked on an unresolved human approval (an
 *     `approval.requested` with no matching `approval.resolved` is a *waiting*
 *     state, not a dropped one — never seal it as `runtime_dropped`)
 *   - the run is NOT an optimistic enqueue record that has already been mapped
 *     to a canonical backend run. `enqueueMessage`
 *     prewrites `message.received` + `run.started` under the caller's
 *     idempotency key so Tedix OS/MCP reads have an immediate durable row; the first
 *     backend runtime event fills `chat_dispatch_idempotency.run_id`. Once that
 *     mapped run has a terminal/success signal or recent progress, the
 *     optimistic row is a dispatch receipt, not an orphaned runtime run.
 *
 * Originates from runtime drops (gateway wedge during dispatch, cold-boot
 * timeout, worker crash mid-flight) that leave the ledger advertising
 * `queued` forever. The sweep writes a terminal `run.failed` event with
 * `reason: "runtime_dropped"`. Capped per tick to keep latency bounded;
 * historic backlogs drain naturally over a handful of ticks.
 */

export /**
 * Orphan-run sweep.
 *
 * A "run" is orphaned when:
 *   - `run.started` was written more than `orphanAgeMinutes` minutes ago
 *   - no terminator (`run.completed` / `run.failed` / `run.canceled`) exists
 *     for the same `(tediId, runId)`
 *   - no PROGRESS event — `message.delta`, `tool.started` / `tool.completed`
 *     / `tool.failed`, the T1.1 `message.progress` heartbeat, or a
 *     `step.completed` / `step.retry` marker — was written for the same
 *     `(tediId, runId)` in the last `activityWindowMinutes` minutes. Checking
 *     `message.delta` alone would false-seal a turn in a long SILENT tool call
 *     (it emits `tool.*` but no assistant text), so the real `run.completed`
 *     would then be blocked by the terminal dedup. The heartbeat/step kinds
 *     mean LIVENESS (not wall-clock) gates the sweep: a workflow turn mid
 *     deploy-recovery retry (`step.retry`) or a long streaming round with
 *     progress heartbeats is never sealed while it is demonstrably alive.
 *   - the run is NOT parked on an unresolved human approval (an
 *     `approval.requested` with no matching `approval.resolved` is a *waiting*
 *     state, not a dropped one — never seal it as `runtime_dropped`)
 *   - the run is NOT an optimistic enqueue record that has already been mapped
 *     to a canonical backend run. `enqueueMessage`
 *     prewrites `message.received` + `run.started` under the caller's
 *     idempotency key so Tedix OS/MCP reads have an immediate durable row; the first
 *     backend runtime event fills `chat_dispatch_idempotency.run_id`. Once that
 *     mapped run has a terminal/success signal or recent progress, the
 *     optimistic row is a dispatch receipt, not an orphaned runtime run.
 *
 * Originates from runtime drops (gateway wedge during dispatch, cold-boot
 * timeout, worker crash mid-flight) that leave the ledger advertising
 * `queued` forever. The sweep writes a terminal `run.failed` event with
 * `reason: "runtime_dropped"`. Capped per tick to keep latency bounded;
 * historic backlogs drain naturally over a handful of ticks.
 */
const ORPHAN_DEFAULT_AGE_MINUTES = 12;

export const ORPHAN_DEFAULT_ACTIVITY_WINDOW_MINUTES = 12;

export type OrphanRunCandidate = DbOrphanRunCandidate;

export async function findOrphanRuns(
	db: DbClient,
	options: {
		now?: Date;
		organizationId?: string;
		dueIds?: string[];
		orphanAgeMinutes?: number;
		activityWindowMinutes?: number;
		lookbackDays?: number;
		limit?: number;
	} = {},
): Promise<OrphanRunCandidate[]> {
	return findOrphanRunsQuery(db, options);
}

export type OrphanRunHealth = {
	asOf: string;
	organizationId: string;
	thresholds: {
		orphanAgeMinutes: number;
		activityWindowMinutes: number;
	};
	sampleLimit: number;
	candidateCount: number;
	candidateCountRelation: "exact" | "at_least";
	succeededLostCount: number;
	succeededLostCountRelation: "exact" | "at_least";
	truncated: boolean;
	samples: OrphanRunCandidate[];
};

/**
 * Read-only, org-scoped projection of the exact predicate used by the mutating
 * orphan sweep. Counts are exact when the bounded scan fits; when it does not,
 * the endpoint reports an explicit lower bound rather than inventing fleet
 * precision from a capped page.
 */

/**
 * Read-only, org-scoped projection of the exact predicate used by the mutating
 * orphan sweep. Counts are exact when the bounded scan fits; when it does not,
 * the endpoint reports an explicit lower bound rather than inventing fleet
 * precision from a capped page.
 */
export async function getOrphanRunHealth(
	db: DbClient,
	organizationId: string,
	options: {
		now?: Date;
		orphanAgeMinutes?: number;
		activityWindowMinutes?: number;
		sampleLimit?: number;
	} = {},
): Promise<OrphanRunHealth> {
	const now = options.now ?? new Date();
	const orphanAgeMinutes =
		options.orphanAgeMinutes ?? ORPHAN_DEFAULT_AGE_MINUTES;
	const activityWindowMinutes =
		options.activityWindowMinutes ?? ORPHAN_DEFAULT_ACTIVITY_WINDOW_MINUTES;
	const sampleLimit = options.sampleLimit ?? 25;
	const candidates = await findOrphanRuns(db, {
		now,
		organizationId,
		orphanAgeMinutes,
		activityWindowMinutes,
		limit: sampleLimit + 1,
	});
	const truncated = candidates.length > sampleLimit;
	const relation = truncated ? "at_least" : "exact";
	return {
		asOf: now.toISOString(),
		organizationId,
		thresholds: {
			orphanAgeMinutes,
			activityWindowMinutes,
		},
		sampleLimit,
		candidateCount: candidates.length,
		candidateCountRelation: relation,
		succeededLostCount: candidates.filter(
			(candidate) => candidate.succeededLost,
		).length,
		succeededLostCountRelation: relation,
		truncated,
		samples: candidates.slice(0, sampleLimit),
	};
}

export type OrphanSweepResult = {
	swept: number;
	skipped: number;
	errors: string[];
	sweptRunIds: string[];
	/** Sealed children whose parent Home run was driven terminal via `onSealed`. */
	propagatedRunIds: string[];
};

/** What the sweep tells an `onSealed` hook about a child it just sealed. */
export type OrphanSealedChild = {
	candidate: OrphanRunCandidate;
	terminalKind: "run.completed" | "run.failed";
	message: string;
	sealedAt: string;
};

export async function sweepOrphanRuns(
	db: DbClient,
	options: {
		now?: Date;
		dueIds?: string[];
		orphanAgeMinutes?: number;
		activityWindowMinutes?: number;
		lookbackDays?: number;
		limit?: number;
		/**
		 * Parent propagation. Invoked once per child the sweep actually sealed
		 * (never for skipped/duplicate seals) so a delegated child's Home run and
		 * delegation receipt can be driven terminal instead of saying "Running"
		 * forever. Returns whether a parent was updated. The tick wires
		 * `propagateSweptChildFailureToHomeRun` here; a hook error is recorded in
		 * `errors` and never blocks the remaining candidates.
		 */
		onSealed?: (sealed: OrphanSealedChild) => Promise<boolean>;
	} = {},
): Promise<OrphanSweepResult> {
	const now = options.now ?? new Date();
	const candidates = await findOrphanRuns(db, {
		...options,
		now,
	});
	const result: OrphanSweepResult = {
		swept: 0,
		skipped: 0,
		errors: [],
		sweptRunIds: [],
		propagatedRunIds: [],
	};
	for (const candidate of candidates) {
		const createdAt = new Date().toISOString();
		// Only a completed message without failure/cancellation markers can
		// recover a lost success terminal. Artifacts prove intermediate output,
		// not turn success. `run.completed` carries no `payload.reason` (taxonomy
		// invariant); recovery provenance lives in `runtimeMetadata` so Mission
		// Control success-rate analytics stay accurate.
		const terminalKind = candidate.succeededLost
			? "run.completed"
			: "run.failed";
		const message = candidate.succeededLost
			? "Runtime produced a completed turn but lost its terminal event. Auto-completed by orphan sweep."
			: "Runtime dropped before emitting a terminal event. Auto-failed by orphan sweep.";
		const id = runtimeEventId({
			conversationId: candidate.conversationId ?? undefined,
			createdAt,
			kind: terminalKind,
			runId: candidate.runId,
			runtimeBackend: candidate.runtimeBackend,
			tediId: candidate.tediId,
		});
		try {
			const inserted = await insertOrphanTerminalEvent(db, {
				id,
				organizationId: candidate.organizationId,
				tediId: candidate.tediId,
				kind: terminalKind,
				conversationId: candidate.conversationId ?? undefined,
				runId: candidate.runId,
				runtimeBackend: candidate.runtimeBackend,
				runtimeExternalId: candidate.runtimeExternalId ?? undefined,
				runtimeMetadata: candidate.succeededLost
					? {
							source: "scheduled.sweepOrphanRuns",
							recoveredFrom: "terminal_lost",
							startedEventId: candidate.startedEventId,
							startedAt: candidate.startedAt,
							sweptAt: createdAt,
						}
					: {
							source: "scheduled.sweepOrphanRuns",
							reason: "runtime_dropped",
							startedEventId: candidate.startedEventId,
							startedAt: candidate.startedAt,
							sweptAt: createdAt,
						},
				payload: candidate.succeededLost
					? { message }
					: {
							reason: "runtime_dropped" satisfies RunTerminalReason,
							message,
						},
				createdAt,
			});
			if (inserted) {
				result.swept += 1;
				result.sweptRunIds.push(candidate.runId);
				// This event bypasses `insertRuntimeEvent`, so close the run record
				// here; a failure is left to the hourly ended-run close.
				try {
					await settleSubmission(db, {
						submissionId: `sub:${candidate.runId}`,
						organizationId: candidate.organizationId,
						outcome: candidate.succeededLost ? "settled" : "failed",
						error: candidate.succeededLost ? null : message,
					});
				} catch (err) {
					result.errors.push(
						`runId=${candidate.runId}: run record close failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
				if (options.onSealed) {
					try {
						const propagated = await options.onSealed({
							candidate,
							terminalKind,
							message,
							sealedAt: createdAt,
						});
						if (propagated) result.propagatedRunIds.push(candidate.runId);
					} catch (err) {
						result.errors.push(
							`runId=${candidate.runId}: parent propagation failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				}
			} else {
				result.skipped += 1;
			}
		} catch (err) {
			result.errors.push(
				`runId=${candidate.runId}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	return result;
}
