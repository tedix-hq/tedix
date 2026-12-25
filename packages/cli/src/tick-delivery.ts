import { policyExecutors } from "./lane-routing";
import { recordDispatcherIdle } from "./dispatcher-health-record";
import {
	observeDispatcherSkip,
	type DispatcherSkipObservation,
} from "./dispatcher-health-source";
import { idleReason } from "./lane-idle";
import { laneNotBefore, laneHoldReason } from "./lane-deferrals";
import type { Receipt } from "./lane-receipts";
import { hasSettledOutcome } from "./lane-retry-state";
import type { DispatchItem } from "./lane-dispatch-projection";
import { dispatchSkip } from "./lane-dispatch-skips";
import { alive } from "./lane-processes";
import type { tickDeliveryHost } from "./runner-tick";

function awaitsLiveSettlement(row: Receipt) {
	return (
		!!row.attemptId &&
		row.admissionState === "admitted" &&
		!row.leaseRejected &&
		(row.phase === "settling" ||
			(row.phase === "settled" && row.pendingCommitProof !== undefined))
	);
}

/**
 * Retries every finished run whose settlement is retained while its Attempt
 * is live, before admission reads new Work. Its Work is not on the ready list
 * admission reads. On 25 Dec 2026 a busy T3 lane took about 20 minutes per
 * pass and retried one such run per pass at its end; finished runs waited
 * past their lease bridge, expired, and their Work ran again.
 */
export async function retryLiveSettlements(
	host: ReturnType<typeof tickDeliveryHost>,
	retained: Receipt[],
) {
	for (const row of retained) {
		if (host.stopping) return;
		if (!awaitsLiveSettlement(row)) continue;
		if (!hasSettledOutcome(row) && row.pid && alive(row.pid)) continue;
		await host.reconcileRetained(row, true);
	}
}

/** How often an `--accept-proposed` dispatcher sweeps proposals. */
const PROPOSAL_SWEEP_INTERVAL_MS = 5 * 60_000;

/**
 * Ends a pass: historical delivery of retained runs, a few hold and
 * not-before records within the per-pass budget, the proposal sweep, the
 * idle sample and idle takeover.
 */
export async function deliverRetainedRecords(
	host: ReturnType<typeof tickDeliveryHost>,
	{
		skips,
		observedAt,
		retained,
		blockers,
		admissionPause,
		healthSource,
		preflightFailed,
	}: {
		skips: Map<string, DispatcherSkipObservation>;
		observedAt: string;
		retained: Receipt[];
		blockers: Map<string, string>;
		admissionPause: string | null | undefined;
		healthSource: boolean;
		preflightFailed: boolean | undefined;
	},
) {
	// Historical delivery must not queue ahead of admission or lease renewal.
	// Live orphan fences above remain synchronous even while Work is running.
	// Live settlements were already retried by retryLiveSettlements.
	if (!host.stopping && !host.preparing.size) {
		for (let n = 0; n < retained.length; n++) {
			const row = retained[host.reconciliationCursor++ % retained.length]!;
			if (awaitsLiveSettlement(row)) continue;
			if (!hasSettledOutcome(row) && row.pid && alive(row.pid)) continue;
			if (await host.reconcileRetained(row, host.running.size > 0)) break;
		}
	}
	// A few per pass: each record costs a Work read on the login's budget.
	for (let n = 0, recorded = 0; n < retained.length && recorded < 3; n++) {
		const row = retained[n]!;
		if (
			host.stopping ||
			host.running.has(row.itemId) ||
			host.maintenance.has(row.itemId)
		)
			continue;
		const notBefore = laneNotBefore(row);
		if (notBefore) {
			if (await host.recordNotBefore(row, notBefore)) recorded++;
			continue;
		}
		const reason = row.holdRecorded ? undefined : laneHoldReason(row);
		if (reason && (await host.recordHold(row, reason))) recorded++;
	}
	if (
		!host.admissionClosed &&
		!host.preparing.size &&
		host.options.acceptProposed &&
		!preflightFailed &&
		host.options.project &&
		Date.now() - host.proposalsSweptAt >= PROPOSAL_SWEEP_INTERVAL_MS
	) {
		host.proposalsSweptAt = Date.now();
		await host.acceptProposedWork();
	}

	host.maintenance.afterPickup(retained, blockers);
	const hasCapacity = !host.preparing.size;
	const idle = {
		observedAt: new Date().toISOString(),
		held: 0,
		waitingOnPerson: 0,
		noCoordinator: 0,
		other: 0,
		complete: hasCapacity && !host.isCoordinated,
	};
	if (
		hasCapacity &&
		host.isCoordinated &&
		Date.now() - host.coordinatorSample.at >= 60_000 &&
		healthSource &&
		!admissionPause
	) {
		const previous = host.coordinatorSample;
		host.coordinatorSample = {
			at: Date.now(),
			skips: new Map(),
			complete: false,
		};
		try {
			const acceptedProject = await host.acceptedProject();
			for (let offset = 0; offset < 1000; offset += 100) {
				const page = await host.call<{
					data: DispatchItem[];
					pagination: { hasMore: boolean };
				}>([
					"work",
					"list",
					"--input",
					JSON.stringify({
						// The gateway trims Work reads to a few fields unless asked; routing needs
						// metadata (the dispatch plan pin, tags, run block).
						detail: "full",
						disposition: "accepted",
						executor:
							host.options.executor === "any-local"
								? [...policyExecutors(host.policy), "any-local"]
								: host.options.executor,
						projectId: acceptedProject,
						limit: 100,
						offset,
					}),
				]);
				if (
					!Array.isArray(page.data) ||
					typeof page.pagination?.hasMore !== "boolean"
				)
					break;
				for (const item of page.data) {
					const reason = dispatchSkip(
						item,
						[],
						host.options.executor,
						host.isCoordinated,
						await host.availableRepository(item),
						host.options.project,
					);
					if (
						reason &&
						(reason === "Work has no ready coordinator selection" ||
							reason.startsWith("Coordinator hold"))
					)
						host.coordinatorSample.skips.set(
							item.id,
							observeDispatcherSkip(
								item,
								reason,
								observedAt,
								Date.now() - previous.at < 120_000
									? previous.skips.get(item.id)
									: undefined,
							),
						);
				}
				if (!page.pagination.hasMore) {
					host.coordinatorSample.complete = true;
					break;
				}
				if (!page.data.length) break;
			}
		} catch (error) {
			host.log("idle-observation-unavailable", undefined, String(error));
		}
	}
	if (hasCapacity && host.isCoordinated && host.coordinatorSample.at) {
		idle.complete = host.coordinatorSample.complete;
		idle.observedAt = new Date(host.coordinatorSample.at).toISOString();
		for (const [id, skip] of host.coordinatorSample.skips) {
			if (!host.events.idleItems.has(id))
				host.events.idleItems.set(id, idleReason(skip.reason));
			if (
				!admissionPause &&
				Date.now() - host.coordinatorSample.at < 120_000 &&
				skip.repeated &&
				!skips.has(id)
			)
				skips.set(id, skip);
		}
	}
	for (const reason of host.events.idleItems.values()) idle[reason]++;
	recordDispatcherIdle(host.directory, idle);
	if (!host.admissionClosed && !admissionPause && !host.preparing.size)
		await host.takeIdleWork();
}
