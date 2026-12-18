import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { type WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentTraits } from "./agent-traits";
import { BOOTSTRAP_AWAITING_APPROVAL } from "./external-agent-gateway";
import { UUID_RE } from "./work-identity";
import { pollWorkReads } from "./lane-dispatch-gateway";
import {
	policyExecutors,
	LocalExecutorCapacityError,
	LocalExecutorPreflightError,
	type LocalExecutor,
} from "./lane-routing";
import {
	recordDispatcherAdmissionPoll,
	recordDispatcherHold,
} from "./dispatcher-health-record";
import {
	observeDispatcherSkip,
	type DispatcherSkipObservation,
} from "./dispatcher-health-source";
import {
	isSharedDeferral,
	savedAdmissionReasons,
	isNotBeforeDeferral,
	missingExecutorCapability,
	admissionRetryAt,
} from "./lane-deferrals";
import { readReceipt } from "./lane-receipt-io";
import type { Receipt } from "./lane-receipts";
import {
	hasSettledOutcome,
	hasRetiredQuestion,
	nativePreparationTimedOut,
} from "./lane-retry-state";
import {
	assignedExecutor,
	matchesLaneAssignment,
} from "./lane-dispatch-assignment";
import { cancelledWithoutVerdict } from "./lane-dispatch-attempts";
import {
	type QueueReadiness,
	type DispatchItem,
	dispatchReadyRows,
} from "./lane-dispatch-projection";
import { OWNER_HOLD } from "./lane-dispatch-requests";
import {
	dispatchSkip,
	liveDispatchSkip,
	OUTSIDE_RUNNER_PROJECT,
} from "./lane-dispatch-skips";
import { alive } from "./lane-processes";
import type { tickAdmissionHost } from "./runner-tick";

export class RunnerIdentityApprovalError extends Error {}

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
	host: ReturnType<typeof tickAdmissionHost>,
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
		const reads = pollWorkReads(
			new Map(
				page.data
					.filter((item) => !host.admission.attemptLimitHold(item))
					.map((item) => [item.id, item]),
			),
			host.call,
			(item, readiness) => host.admission.rememberAttemptLimit(item, readiness),
		);
		for (let item of page.data) {
			if (host.admissionClosed) break;
			if (!recheckRound && listed.has(item.id)) continue;
			listed.add(item.id);
			host.coordinatorSample.skips.delete(item.id);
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
				let reason =
					host.needsProjectFolder(item) ??
					(await host.pollRevisionSkip(item)) ??
					liveDispatchSkip(item, []);
				let current = item;
				// The owner's answer arrives as a comment, which only the per-item
				// read shows; an unanswered item is read again after the window.
				// A delegation found once stands for this revision: preparation
				// reads the comments again before any admission.
				const heldKey = `delegation:${item.id}:${item.version}`;
				if (reason?.startsWith(OWNER_HOLD) && host.delegated.has(heldKey))
					reason = undefined;
				if (
					reason?.startsWith(OWNER_HOLD) &&
					item.accountableOwnerType === "user" &&
					item.accountableOwnerId &&
					Date.now() >= (host.recheckAfter.get(heldKey) ?? 0)
				) {
					if (!recheckRound) {
						rechecks.push(item);
						continue;
					}
					const detail = await host
						.call<{
							workItem: DispatchItem;
							comments: WorkItemComment[];
						}>([
							"work",
							"get",
							item.id,
							"--input",
							'{"detail":"full","view":"comments"}',
						])
						.catch((error) => {
							host.holdRecheck(heldKey);
							deferItemRead(
								item,
								"delegation-read-deferred",
								error,
								host.recheckAfter.get(heldKey),
							);
						});
					if (!detail) continue;
					current = { ...item, ...detail.workItem };
					reason = dispatchSkip(
						current,
						detail.comments ?? [],
						host.options.executor,
						host.isCoordinated,
						await host.availableRepository(current),
						host.options.project,
					);
					if (reason) host.holdRecheck(heldKey);
					else {
						host.recheckAfter.delete(heldKey);
						if (host.delegated.size > 2048) host.delegated.clear();
						host.delegated.add(heldKey);
					}
				}
				const assigned = assignedExecutor(item);
				const assignedTraits =
					typeof assigned === "string" ? agentTraits(assigned) : undefined;
				if (!reason && assignedTraits?.requiresSandboxStatusCheck) {
					const status = await host.devinStatus();
					if (!status.available) {
						observeSkip(item, status.reason);
						host.logSkipped(item, status.reason);
						continue;
					}
				}
				if (
					!reason &&
					typeof assigned === "string" &&
					assignedTraits?.requiresPreDispatchAvailabilityCheck &&
					!host.availability[assigned as LocalExecutor]?.available
				) {
					const detail =
						host.availability[assigned as LocalExecutor]?.reason ??
						`${assigned} is unavailable`;
					observeSkip(item, detail);
					host.logSkipped(item, detail);
					continue;
				}
				if (reason) {
					observeSkip(current, reason);
					if (reason !== OUTSIDE_RUNNER_PROJECT)
						host.logSkipped(current, reason);
					await host.requestDelegation(current, reason);
					continue;
				}
				if (
					retained.some(
						(row) =>
							row.itemId === item.id &&
							row.laneResult?.outcome === "already_satisfied" &&
							(row.pendingCommitProof !== undefined || row.completionPending),
					)
				) {
					const reason =
						"Existing outcome proof or completion remains retained";
					observeSkip(item, reason);
					host.logSkipped(item, reason);
					continue;
				}
				const waits = retained.filter(
					(row) =>
						row.itemId === item.id &&
						row.laneResult?.outcome === "waiting_on_user" &&
						!row.waitResponseId &&
						row.waitReleasedAt === undefined,
				);
				if (waits.length && !(await host.releaseWaits(waits, item.version))) {
					const reason =
						"Existing Interaction has no verified resolving human response";
					observeSkip(item, reason);
					host.log("waiting-on-user", item.id, reason);
					continue;
				}
				let previous: Receipt | undefined;
				try {
					if (existsSync(host.path(item)))
						previous = readReceipt(host.path(item));
				} catch (error) {
					deferItemRead(item, "receipt-read-deferred", error);
					continue;
				}
				const identityApproval =
					typeof assigned === "string"
						? host.identityApproval(assigned)
						: undefined;
				if (identityApproval) {
					observeSkip(item, identityApproval);
					await host.failOver(
						item,
						new RunnerIdentityApprovalError(identityApproval),
					);
					continue;
				}
				if (
					previous?.preparationFailure?.message.includes(
						BOOTSTRAP_AWAITING_APPROVAL,
					)
				) {
					delete previous.preparationFailure;
					host.save(host.path(item), previous);
				}
				if (
					previous?.held &&
					previous.note ===
						"Two hard-tier Attempts failed. Split the remaining outcome into smaller Work Items before another Attempt."
				) {
					// This old local hold could include environment failures. The
					// server now decides from the classified Attempt history.
					delete previous.held;
					host.save(host.path(item), previous);
				}
				if (
					previous?.phase === "settled" &&
					(previous.outcome === "cancelled" ||
						previous.outcome === "rejected") &&
					previous.admissionState === "admitted" &&
					!previous.held &&
					previous.pendingCommitProof === undefined &&
					!previous.pendingObservation &&
					!previous.completionPending &&
					!host.running.has(item.id) &&
					!host.maintenance.has(item.id) &&
					(!previous.pid || !alive(previous.pid)) &&
					Date.now() >= (previous.recheckAt ?? 0)
				) {
					// Older reconciliation parked retryable results as terminal receipts.
					// Canonical history must permit retry before releasing the receipt.
					const history = await host.proof
						.admissionHistory(item.id, undefined, undefined, reads.attempts)
						.catch((error) => {
							observeSkip(item, String(error));
							host.log("receipt-recovery-held", item.id, String(error));
						});
					if (!history) continue;
					const attempt = history.data.find(
						(row) =>
							row.id === previous.attemptId &&
							row.externalSessionKey === previous.session &&
							row.metadata?.dispatchVersion === item.version,
					);
					if (
						attempt &&
						(attempt.outcome === "rejected" ||
							cancelledWithoutVerdict(attempt, previous))
					) {
						previous.phase = "deferred";
						host.save(host.path(item), previous);
						host.log("receipt-reconciled", item.id, attempt.id);
					}
				}
				// Readiness can release an admission pause, but cannot erase an
				// agent's saved wait, including after a dispatcher restart.
				if (
					previous?.phase === "deferred" &&
					(previous.sharedDeferral ||
						(previous.admissionRetryAt !== undefined &&
							((previous.notBeforeDeferred &&
								isSharedDeferral(previous.note)) ||
								savedAdmissionReasons(previous.note).some(
									(reason) =>
										isRecord(reason) && isSharedDeferral(reason.detail),
								)))) &&
					!(
						previous.laneResult?.outcome === "deferred" &&
						previous.laneResult.notBefore
					) &&
					!previous.held &&
					!previous.approvalWait &&
					!hasRetiredQuestion(previous)
				) {
					const key = `shared-deferral:${item.id}:${item.version}`;
					if (Date.now() < (host.recheckAfter.get(key) ?? 0)) {
						observeSkip(
							item,
							previous.note ?? "Deferred Work is not ready",
							previous.admissionRetryAt ?? previous.recheckAt,
						);
						continue;
					}
					host.holdRecheck(key);
					const readiness = await host
						.call<QueueReadiness>(
							["work", "readiness", item.id],
							previous.session,
							previous.executorKey,
						)
						.catch((error) =>
							deferItemRead(
								item,
								"retained-readiness-deferred",
								error,
								host.recheckAfter.get(key),
							),
						);
					if (!readiness) continue;
					if (!readiness.ready) {
						host.admission.rememberAttemptLimit(item, readiness);
						observeSkip(
							item,
							readiness.reasons[0]?.detail ?? "Deferred Work is not ready",
							previous.admissionRetryAt ?? previous.recheckAt,
						);
						continue;
					}
					previous.recheckAt = 0;
					delete previous.admissionRetryAt;
					delete previous.sharedDeferral;
					delete previous.notBeforeDeferred;
					host.save(host.path(item), previous);
				}
				if (Date.now() < (previous?.admissionRetryAt ?? 0)) {
					if (previous?.note && !isNotBeforeDeferral(previous))
						host.events.admissionErrors.set(item.id, previous.note);
					observeSkip(
						item,
						previous?.note ?? "Admission retry is deferred",
						previous?.admissionRetryAt,
					);
					continue;
				}
				if (Date.now() < (previous?.preparationFailure?.retryAt ?? 0)) {
					host.events.admissionErrors.set(
						item.id,
						previous!.preparationFailure!.message,
					);
					await host.failOver(
						item,
						new Error(previous!.preparationFailure!.message),
					);
					observeSkip(
						item,
						previous?.note ?? "Preparation retry is deferred",
						previous?.preparationFailure?.retryAt,
					);
					continue;
				}
				if (
					previous?.phase === "settling" &&
					!host.running.has(item.id) &&
					!host.maintenance.has(item.id) &&
					(!previous.pid || !alive(previous.pid)) &&
					Date.now() >= (previous.recheckAt ?? 0)
				) {
					// The retained-receipt sweep yields to every preparation, so a busy
					// lane never reaches it. Retry settlement before the skip check so
					// a terminal Attempt defers and this revision can be re-admitted.
					host.settlementChecked.add(host.path(item));
					await host.retrySettlement(previous);
					continue;
				}
				if (
					previous?.phase === "settled" &&
					previous.outcome === "succeeded" &&
					previous.completionPending === undefined
				) {
					previous.completionPending = true;
					host.save(host.path(item), previous);
				}
				const previousProcessFinished =
					previous &&
					(hasSettledOutcome(previous) ||
						hasRetiredQuestion(previous) ||
						((previous.waitResponseId !== undefined ||
							previous.waitReleasedAt !== undefined) &&
							previous.outcome === "cancelled" &&
							previous.admissionState === "admitted"));
				if (
					previous?.phase === "deferred" &&
					nativePreparationTimedOut(previous)
				)
					previous.held = false;
				const decision = item.metadata?.decisionContinuation;
				if (
					previous?.approvalWait &&
					previous.phase === "deferred" &&
					previous.version === item.version
				) {
					const approved =
						isRecord(decision) &&
						decision.kind === "approval" &&
						decision.requestId === previous.approvalWait.id;
					if (!approved) {
						const key = `approval-wait:${item.id}:${item.version}`;
						if (
							Date.now() <
							Math.max(previous.recheckAt ?? 0, host.recheckAfter.get(key) ?? 0)
						)
							continue;
						const readiness = await host
							.call<QueueReadiness>(
								["work", "readiness", item.id],
								previous.session,
								previous.executorKey,
							)
							.catch((error) => {
								host.holdRecheck(key, Date.now() + 60_000);
								deferItemRead(
									item,
									"retained-readiness-deferred",
									error,
									host.recheckAfter.get(key),
								);
							});
						if (!readiness) continue;
						if (!readiness.ready) {
							host.admission.rememberAttemptLimit(item, readiness);
							previous.recheckAt = Date.now() + 60_000;
							host.save(host.path(item), previous);
							continue;
						}
					}
					previous.recheckAt = 0;
				}
				if (
					previous?.version === item.version &&
					hasRetiredQuestion(previous)
				) {
					observeSkip(
						item,
						"Waiting for an answer to the run's question. This ended run cannot accept answer messages. An organization owner/admin or the item's tedi owner/steward must record the answer in the Work description with update_work_item. The revised task can start a fresh Attempt; a Work comment alone does not resume it.",
					);
					continue;
				}
				if (
					previous?.phase === "deferred" &&
					previous.laneResult?.outcome === "deferred" &&
					!previous.held &&
					isRecord(decision) &&
					typeof decision.responseId === "string" &&
					UUID_RE.test(decision.responseId) &&
					decision.responseId !== previous.decisionResponseId
				) {
					previous.recheckAt = 0;
					host.save(host.path(item), previous);
				}

				if (
					previous?.phase === "deferred" &&
					previous.laneResult?.outcome === "deferred" &&
					!previous.laneResult.notBefore &&
					!previous.held &&
					!previous.approvalWait &&
					!hasRetiredQuestion(previous) &&
					Date.now() < (previous.recheckAt ?? 0)
				) {
					const key = `deferral:${item.id}:${item.version}`;
					if (Date.now() >= (host.recheckAfter.get(key) ?? 0)) {
						const readiness = await reads.readiness(item).catch((error) => {
							host.holdRecheck(key, previous.recheckAt);
							deferItemRead(
								item,
								"readiness-deferred",
								error,
								host.recheckAfter.get(key),
							);
						});
						if (!readiness) continue;
						// Only canonical readiness can release a saved wait after a
						// dependency or approval change; a restart is not a change.
						if (
							readiness.ready &&
							readiness.gates?.some(
								(gate) =>
									gate.gate === "not_before" && gate.evaluation === "passed",
							)
						) {
							previous.recheckAt = 0;
							host.save(host.path(item), previous);
						} else host.holdRecheck(key, previous.recheckAt);
					}
				}

				if (
					previous?.phase === "settled" &&
					previous.outcome === "failed" &&
					previous.pendingCommitProof === undefined &&
					!previous.pendingObservation
				) {
					previous.phase = "deferred";
				}
				if (
					host.running.has(item.id) ||
					host.awaitingCleanup.has(item.id) ||
					host.preparing.has(item.id)
				) {
					// A newer revision waits for this runner's in-flight preparation,
					// which re-reads the Work and stops before admission.
					const held = await host
						.heldRunState(
							item.id,
							retained
								.filter((row) => row.itemId === item.id && row.attemptId)
								.sort((a, b) => b.version - a.version)[0],
						)
						.catch((error) => ({
							released: false,
							state: `Attempt state unread: ${String(error).slice(0, 200)}`,
						}));
					const reason = held.released
						? "Its ended run was released; a fresh Attempt can start on the next pass"
						: "Already preparing or running here";
					observeSkip(item, reason);
					host.logSkipped(item, `${reason} (${held.state})`);
					continue;
				}
				if (
					previous &&
					(previous.admissionState === "unknown" ||
						previous.held ||
						(previous.attemptId && previous.phase !== "deferred") ||
						!["deferred", "failed", "preparing"].includes(previous.phase) ||
						(previous.pid && alive(previous.pid) && !previousProcessFinished) ||
						Date.now() < (previous.recheckAt ?? 0))
				) {
					const reason =
						"This Work revision has a retained receipt or pending reconciliation";
					if (
						previous.admissionState === "not_sent" &&
						previous.note &&
						!isNotBeforeDeferral(previous)
					)
						host.events.admissionErrors.set(item.id, previous.note);
					observeSkip(
						item,
						`${reason}${previous.note ? `: ${previous.note}` : ""}`,
						previous.recheckAt && Date.now() < previous.recheckAt
							? previous.recheckAt
							: undefined,
					);
					host.logSkipped(
						item,
						`${reason}${previous.note ? `: ${previous.note}` : ""}`,
					);
					continue;
				}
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
				if (selected === null) continue;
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
					if ((await host.placement.chooseTool(item, previous)) !== false) {
						observeSkip(item, "Waiting for an eligible routing decision");
						continue;
					}
				}
				// A capacity pause is never held, so it would cost a Work read on
				// every retry; routing is local and preparation routes again.
				const route = (() => {
					try {
						return host.placement.canChooseSettings(item, host.policy)
							? host.placement.routeWithPick(item, host.policy, previous).route
							: host.offers.route(item, undefined, host.policy, {
									stick: true,
								});
					} catch (error) {
						if (error instanceof LocalExecutorCapacityError) return error;
					}
				})();
				if (route instanceof LocalExecutorCapacityError) {
					const paused = route;
					if (paused instanceof LocalExecutorPreflightError) {
						observeSkip(item, "The executor preflight check failed");
					} else {
						observeSkip(item, paused.message);
						host.logSkipped(item, String(paused));
					}
					if (host.options.executor === "any-local")
						await host.placement.noteAllAtLimits(item);
					else await host.failOver(item, paused);
					continue;
				}
				if (!route && host.placement.canChooseSettings(item, host.policy))
					continue;
				const reassignment =
					route && (await host.reassignRoutedWork(item, route));
				if (reassignment) {
					observeSkip(item, reassignment.reason, reassignment.retryAt);
					host.logSkipped(item, reassignment.reason);
					continue;
				}
				if (
					previous?.session &&
					previous.executorKey &&
					route &&
					route.executor === previous.routing?.executor &&
					missingExecutorCapability(savedAdmissionReasons(previous.note))
				) {
					// The link belongs to the principal. Recheck it without opening
					// a new thread, after fresh candidates across all pages.
					const readiness = await host
						.call<QueueReadiness>(
							["work", "readiness", item.id],
							previous.session,
							previous.executorKey,
						)
						.catch((error) =>
							deferItemRead(item, "retained-readiness-deferred", error),
						);
					if (
						!readiness ||
						host.admission.rememberAttemptLimit(item, readiness)
					)
						continue;
					const missing =
						readiness.ready === false &&
						Array.isArray(readiness.reasons) &&
						missingExecutorCapability(readiness.reasons);
					if (missing) {
						previous.admissionRefusals = (previous.admissionRefusals ?? 0) + 1;
						previous.admissionRetryAt = admissionRetryAt(
							previous.admissionRefusals,
						);
						host.save(host.path(item), previous);
						observeSkip(item, missing, previous.admissionRetryAt);
						continue;
					}
				}
				// A request and the regular pass can finish routing the same item.
				if (host.running.has(item.id)) continue;
				const task = host.admission
					.execute(item, previous, undefined, reads)
					.catch((error) => host.log("failed", item.id, String(error)))
					.finally(() => {
						if (host.running.get(item.id) === task)
							host.running.delete(item.id);
					});
				host.running.set(item.id, task);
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
