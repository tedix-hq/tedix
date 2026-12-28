import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { configureLogStore } from "@tedix/db/log-stores";
import { moveRoutineAuditEventsToLogs } from "@tedix/db/queries/audit/compaction";
import { reconcileWorkInteractionConditions } from "@tedix/db/queries/work-items/interaction-conditions";
import { sweepObsoleteWorkInteractions } from "@tedix/db/queries/work-items/interaction-expiry";
import { flushWorkInteractionDigests } from "@tedix/db/queries/work-items/interaction-digests";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import { notifyStoppedLanes } from "@tedix/db/queries/work-items/lane-stop-notices";
import { recoverStuckLaneWork } from "@tedix/db/queries/work-items/lane-recovery";
import { runHourlyProductionVerification } from "@tedix/db/queries/work-items/production-verification-sweep";
import { settleLapsedChecksInAllOrgs } from "@tedix/db/queries/work-items/lapsed-check-settlement";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/**
 * Also bounds explicit on-demand calls. Scheduled calls receive the smaller
 * batch of Attempt ids claimed from work_due.
 */
const MAX_ATTEMPTS_PER_TICK = 100;

/** True on the first two-minute tick of each UTC hour. */
function staleDelegationSweepDue(scheduledTime: number): boolean {
	return new Date(scheduledTime).getUTCMinutes() < 2;
}
const MAX_INTERACTION_WRITES_PER_TICK = 100;
/**
 * The obsolete-request sweep re-reads every open request of up to ten
 * organizations (~5.5k rows a call on 21 Nov 2026). Run it every ten minutes
 * on the two-minute maintenance tick.
 */
export function interactionExpirySweepDue(scheduledTime: number): boolean {
	return new Date(scheduledTime).getUTCMinutes() % 10 === 0;
}

/**
 * Retire Attempt leases that have elapsed, independently of admission.
 *
 * The ordinary reaper is `work start`: it expires the previous lease in the same
 * batch that acquires a new fence. That is correct and it is the common path,
 * but it is REACHABLE only when the Work Item can be admitted. An item whose
 * operational purpose exception has expired fails admission on the purpose gate
 * before any reaping happens, so its dead lease, its capacity reservation and
 * its budget reservation are stranded permanently — no sequence of `work start`
 * calls can ever clear them.
 *
 * This runs on the two-minute platform tick rather than as a Workflow, a queue
 * consumer or a lazy read-path hook:
 *
 * - It is pure D1 and idempotent, so it needs no durable execution, no retry
 *   state and no ordering guarantee. A Workflow would add a state machine to a
 *   job whose entire recovery strategy is "run again".
 * - Attaching it to a read would reproduce the defect being fixed: retirement
 *   must not depend on someone arriving to do something else.
 * - Two minutes is the same cadence as the other lease-shaped maintenance on
 *   this tick, and it bounds how long a wedged item stays unclaimable to about
 *   one lease heartbeat interval rather than a day.
 * - Riding `trackPlatformCronPath` gives it a receipt, so a sweep that stops
 *   running shows up as `stale` in platform cron health instead of silently
 *   accumulating stranded leases again.
 *
 * This path stays pure D1. Remote follow-through that used to share the tick —
 * kernel request reconciliation and interaction review wakes — runs under its
 * own receipts (`kernel-request-reconcile`, `interaction-review-dispatch`), so
 * a wedged tedi or Durable Object can neither strand the reaper nor make the
 * expiry receipt look like the failing component.
 */
export async function runWorkAttemptLeaseSweeperTick(
	env: CloudflareEnv,
	scheduledTime: number,
	dueIds?: string[],
): Promise<Record<string, number>> {
	const { expiryRunnerSamplePricer } = await import("./expired-attempt-cost");
	return {
		...(await sweepElapsedWorkAttempts(coreQueryDb(env), {
			now: new Date(scheduledTime).toISOString(),
			limit: MAX_ATTEMPTS_PER_TICK,
			dueIds,
			priceRunnerSample: expiryRunnerSamplePricer(env),
		})),
	};
}

/**
 * Run records admitted from here on are closed by this schedule. An older one
 * that is still open had no proof of its end when they were closed once.
 */
const ENDED_RUN_CLOSE_FROM = "2026-12-26T12:00:00.000Z";
const ENDED_RUN_WINDOW_MS = 3 * 86_400_000;

/** Close records, in every organization, whose run has ended. */
async function closeNewEndedRuns(
	env: CloudflareEnv,
	scheduledTime: number,
): Promise<Record<string, number>> {
	const { closeEndedRuns } =
		await import("@tedix/db/queries/runtime-submissions/ended-runs");
	const windowStart = new Date(
		scheduledTime - ENDED_RUN_WINDOW_MS,
	).toISOString();
	const counts = { endedRunsClosed: 0, endedRunsLeftOpen: 0 };
	const deadline = Date.now() + 20_000;
	let cursor: string | undefined;
	do {
		const page = await closeEndedRuns(coreDb(env), {
			createdFrom:
				windowStart > ENDED_RUN_CLOSE_FROM ? windowStart : ENDED_RUN_CLOSE_FROM,
			quietBefore: new Date(scheduledTime - 30 * 60_000).toISOString(),
			environment: env.ENVIRONMENT,
			cursor,
			limit: 100,
			deadline,
		});
		for (const result of page.results)
			counts[result.closed ? "endedRunsClosed" : "endedRunsLeftOpen"] += 1;
		cursor = page.nextCursor ?? undefined;
	} while (cursor && Date.now() < deadline);
	return counts;
}

export async function runWorkMaintenanceTick(
	env: CloudflareEnv,
	scheduledTime: number,
): Promise<Record<string, number>> {
	const now = new Date(scheduledTime).toISOString();
	const hourly = staleDelegationSweepDue(scheduledTime);
	const counts: Record<string, number> = {
		interactionsExpired: 0,
		interactionExpiryCandidates: 0,
		interactionExpiryWrites: 0,
		interactionExpiryDryRuns: 0,
	};

	async function runStep(
		name: string,
		run: () => Promise<Record<string, number> | void>,
	): Promise<void> {
		try {
			Object.assign(counts, await run());
		} catch (error) {
			counts[`${name}Failed`] = 1;
			console.warn(
				JSON.stringify({
					event: "work_maintenance.step_failed",
					step: name,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	}

	await runStep("interactionConditions", async () => {
		await reconcileWorkInteractionConditions(coreQueryDb(env), {
			now,
			limit: 25,
		});
	});
	if (interactionExpirySweepDue(scheduledTime)) {
		await runStep("interactionExpiry", async () => {
			const interactions = await sweepObsoleteWorkInteractions(
				coreQueryDb(env),
				{
					now,
					limit: MAX_INTERACTION_WRITES_PER_TICK,
				},
			);
			return {
				interactionsExpired: interactions.expired,
				interactionExpiryCandidates: interactions.candidates,
				interactionExpiryWrites: interactions.writes,
				interactionExpiryDryRuns: interactions.dryRun,
			};
		});
	}
	// The hourly replay also catches notices made eligible by later Work edits.
	await runStep("laneNotices", async () => ({
		lanesNotified: await notifyStoppedLanes(coreQueryDb(env), now, {
			wholeLedger: hourly,
		}),
	}));
	await runStep("laneRecovery", () =>
		recoverStuckLaneWork(coreQueryDb(env), now),
	);
	await runStep("interactionDigests", () =>
		flushWorkInteractionDigests(coreQueryDb(env), now),
	);
	await runStep("auditMove", async () => {
		const auditDb = coreDb(env);
		configureLogStore(auditDb, env);
		return { auditRowsMoved: await moveRoutineAuditEventsToLogs(auditDb) };
	});
	if (hourly) {
		await runStep("endedRuns", () => closeNewEndedRuns(env, scheduledTime));
		// A Check with no verdict by its deadline settles within the hour.
		await runStep("lapsedCheckSettlement", () =>
			settleLapsedChecksInAllOrgs(coreQueryDb(env), now),
		);
		await runStep("productionVerification", () =>
			runHourlyProductionVerification(coreQueryDb(env), now),
		);
	}
	return counts;
}
