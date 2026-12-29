import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	recordDispatcherAdmissionPoll,
	recordDispatcherHold,
} from "./dispatcher-health-record";
import {
	observeDispatcherSkip,
	type DispatcherSkipObservation,
} from "./dispatcher-health-source";
import { isNotBeforeDeferral } from "./lane-deferrals";
import {
	assignedExecutor,
	matchesLaneAssignment,
} from "./lane-dispatch-assignment";
import { pollWorkReads } from "./lane-dispatch-gateway";
import {
	dispatchReadyRows,
	type DispatchItem,
} from "./lane-dispatch-projection";
import type { Receipt } from "./lane-receipts";
import { policyExecutors, type LocalExecutor } from "./lane-routing";
import { startOwnRun } from "./own-runs";
import { sessionReturnHold } from "./session-return-hold";
import type { TickAdmissionHost } from "./tick-admission-host";
import { checkReceiptEligibility } from "./tick-receipt-eligibility";
import { checkRouteEligibility } from "./tick-route-eligibility";
import { checkWorkEligibility } from "./tick-work-eligibility";

/** A pass with this many failed item checks stops: the fault is likely shared. */
const PASS_ITEM_FAILURE_LIMIT = 3;
/** When an item whose check failed is checked again; later passes skip it until then. */
const ITEM_FAILURE_RECHECK_MS = 60_000;

/**
 * Walks the accepted Work list: owner-answer reads, previously unready
 * starts, retained receipt checks and routing, then admits each startable
 * revision.
 */
export async function admitListedWork(
	host: TickAdmissionHost,
	{
		skips,
		observedAt,
		retained,
		blockers,
		diskHold,
		requested,
	}: {
		skips: Map<string, DispatcherSkipObservation>;
		observedAt: string;
		retained: Receipt[];
		blockers: Map<string, string>;
		diskHold: string | null | undefined;
		requested?: DispatchItem;
	},
) {
	const observeSkip = (
		item: DispatchItem,
		reason: string,
		retryAt?: string | number | null,
	) => {
		if (
			item.disposition !== "accepted" ||
			!matchesLaneAssignment(item, host.options.executor)
		)
			return;
		skips.set(
			item.id,
			observeDispatcherSkip(
				item,
				reason,
				observedAt,
				host.previousSkips.get(item.id),
				retryAt,
			),
		);
	};
	const deferItemRead = (
		item: DispatchItem,
		event: string,
		error: unknown,
		retryAt?: number,
	) => {
		const reason = String(error);
		observeSkip(item, reason, retryAt);
		host.log(event, item.id, reason);
	};
	let offset = 0;
	const machine = host.deps.machineAdmission.status();
	if (machine.holdReason)
		host.log("scheduler-admission-held", undefined, machine.holdReason);
	const preflightFailed =
		host.options.executor !== "any-local" &&
		host.availability[host.options.executor]?.preflightFailed;
	const laneHold =
		diskHold ??
		(preflightFailed ? "The executor preflight check failed" : null);
	const admissionPause = laneHold ?? machine.holdReason;
	// Urgent Work held only by the run cap can ask a lower-priority run to
	// pause, so the list is read even when nothing else would be admitted.
	const runCapHold = (reason: string | null | undefined) =>
		!laneHold && !!reason?.startsWith("Machine run cap reached");
	const healthSource = existsSync(join(host.directory, "health-source.json"));
	if (!requested) recordDispatcherHold(host.directory, laneHold);
	// Owner-answer reads and previously unready starts must wait until the
	// whole list is walked, so they cannot delay fresh starts on later pages.
	const rechecks: DispatchItem[] = requested ? [requested] : [];
	let recheckRound = !!requested;
	const listed = new Set<string>();
	let itemFailures = 0;
	const acceptedProject = await host.acceptedProject();
	while (
		!host.admissionClosed &&
		(admissionPause ? healthSource || runCapHold(admissionPause) : true)
	) {
		const page = recheckRound
			? { data: rechecks.splice(0), pagination: { hasMore: false } }
			: await host
					.call<{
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
							...(host.options.executor === "any-local"
								? {
										executor: [...policyExecutors(host.policy), "any-local"],
									}
								: {
										executor: host.isCoordinated
											? [host.options.executor, "any-local"]
											: host.options.executor,
									}),
							dispatchReadyOnly: true,
							projectId: acceptedProject,
							limit: 100,
							offset,
						}),
					])
					.catch((error: unknown) => {
						if (!admissionPause) throw error;
						host.log("idle-observation-unavailable", undefined, String(error));
					});
		if (!page) break;
		if (
			!dispatchReadyRows(page.data) ||
			typeof page.pagination?.hasMore !== "boolean"
		) {
			if (admissionPause) break;
			throw new Error("Malformed dispatch page");
		}
		if (!admissionPause && offset === 0 && !recheckRound)
			recordDispatcherAdmissionPoll(host.directory);
		const returning = sessionReturnHold(host.directory);
		const routingWaits = new Map<string, string>();
		const reads = pollWorkReads(
			new Map(
				page.data
					.filter((item) => !host.admission.attemptLimitHold(item))
					.map((item) => [item.id, item]),
			),
			host.call,
			(item, readiness) => {
				host.admission.rememberAttemptLimit(item, readiness);
				if (readiness.reassignmentWait)
					routingWaits.set(item.id, readiness.reassignmentWait);
			},
		);
		for (let item of page.data) {
			if (host.admissionClosed) break;
			if (!recheckRound && listed.has(item.id)) continue;
			listed.add(item.id);
			host.coordinatorSample.skips.delete(item.id);
			if (returning?.items.has(item.id)) {
				observeSkip(item, returning.reason, returning.until);
				host.logSkipped(item, returning.reason);
				continue;
			}
			const attemptLimit = host.admission.attemptLimitHold(item);
			if (attemptLimit) {
				observeSkip(item, attemptLimit);
				continue;
			}
			const failedUntil =
				host.itemFailureHolds.get(`${item.id}:${item.version}`) ?? 0;
			if (Date.now() < failedUntil) {
				observeSkip(item, "Its last check failed", failedUntil);
				continue;
			}
			try {
				const blocker = blockers.get(item.id);
				if (blocker) {
					observeSkip(item, blocker);
					continue;
				}
				const pause =
					admissionPause ?? host.deps.machineAdmission.status().holdReason;
				if (pause) {
					const paused =
						item.priority === "urgent" && runCapHold(pause)
							? host.deps.machineAdmission.requestPreemption({
									itemId: item.id,
									title: item.title,
									receipt: host.path(item),
								})
							: null;
					if (paused)
						host.log(
							"preemption-requested",
							item.id,
							`Asked ${paused.itemId}${paused.title ? ` (${paused.title})` : ""} to pause for this urgent Work`,
						);
					observeSkip(
						item,
						paused ? `${pause}; a lower-priority run is pausing for it` : pause,
					);
					continue;
				}

				const eligibility = await checkWorkEligibility(
					host,
					item,
					retained,
					recheckRound,
					observeSkip,
					deferItemRead,
				);
				if (!eligibility) continue;
				if (eligibility === "recheck") {
					rechecks.push(item);
					continue;
				}
				const { assigned } = eligibility;
				const receipt = await checkReceiptEligibility(
					host,
					item,
					assigned,
					retained,
					reads,
					observeSkip,
					deferItemRead,
				);
				if (!receipt) continue;
				const { previous } = receipt;
				if (
					!recheckRound &&
					(previous?.note?.startsWith("Error: Admission not ready:") ||
						isNotBeforeDeferral(previous) ||
						(assigned === "any-local" && previous?.preparationFailure))
				) {
					rechecks.push(item);
					continue;
				}
				const selected = await host.selectAuto(item, previous, reads);
				if (selected === null) {
					const wait = routingWaits.get(item.id);
					if (wait) {
						observeSkip(item, wait);
						host.log("tool-choice-deferred", item.id, wait);
					}
					continue;
				}
				if (selected) {
					if (
						selected.id !== item.id ||
						selected.version !== item.version ||
						assignedExecutor(selected) !== host.options.executor ||
						host.stopping ||
						host.running.has(item.id)
					)
						continue;
					// The move's reply is a plain Work read without the listed grant count.
					item = { ...selected, attemptGrantCount: item.attemptGrantCount };
				} else {
					const availability = host.availability[assigned as LocalExecutor];
					if (
						assigned === host.options.executor &&
						availability &&
						!availability.available &&
						(availability.transient || availability.preflightFailed)
					) {
						observeSkip(item, availability.reason ?? "Executor unavailable");
						await host.failOver(item, new Error(availability.reason));
						continue;
					}
					if (
						(await host.placement.chooseTool(
							item,
							previous,
							undefined,
							undefined,
							{
								reads,
							},
						)) !== false
					) {
						observeSkip(
							item,
							routingWaits.get(item.id) ??
								"Waiting for an eligible routing decision",
						);
						continue;
					}
				}
				if (
					!(await checkRouteEligibility(
						host,
						item,
						previous,
						observeSkip,
						deferItemRead,
					))
				)
					continue;
				// A request and the regular pass can finish routing the same item.
				startOwnRun(host.running, item.id, () =>
					host.admission
						.execute(item, previous, undefined, reads)
						.catch((error) => host.log("failed", item.id, String(error))),
				);
			} catch (error) {
				// A failed write or helper call for one item ends only that
				// item's check. It used to end the pass, and the next pass met
				// the same item first: on 8 Dec 2026 such errors ended 269
				// passes on two runners. A fault shared by every task still
				// ends the pass.
				const reason = String(error);
				if (
					host.stopping ||
					sharedRunnerProblem(reason) ||
					host.cooldownUntil() > Date.now() ||
					++itemFailures >= PASS_ITEM_FAILURE_LIMIT
				)
					throw error;
				const until = Date.now() + ITEM_FAILURE_RECHECK_MS;
				host.holdFailedItem(`${item.id}:${item.version}`, until);
				host.events.admissionErrors.set(item.id, reason);
				observeSkip(item, reason, until);
				host.log(
					"item-check-failed",
					item.id,
					`${reason}; checked again after ${new Date(until).toISOString()}`,
				);
			}
		}
		if (!admissionPause && !page.pagination.hasMore && rechecks.length) {
			recheckRound = true;
			continue;
		}
		// A paused runner only needs a bounded sample for health telemetry.
		if (admissionPause || !page.pagination.hasMore) break;
		offset += page.data.length;
		if (!page.data.length)
			throw new Error("Dispatch pagination made no progress");
	}
	if (!requested && !admissionPause && !host.stopping) {
		for (const itemId of host.revisionSkips.keys())
			if (!listed.has(itemId)) host.revisionSkips.delete(itemId);
	}
	return { admissionPause, healthSource, preflightFailed };
}
