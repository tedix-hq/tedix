import { openCodingAttemptLocalRelay } from "./coding-attempt-local-relay";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolve, sep } from "node:path";
import {
	LocalExecutorCapacityError,
	LocalExecutorPreflightError,
} from "./lane-routing";
import { AgentUnavailable } from "./agent-unavailable";
import { AgentTurnUnconfirmedError } from "./lane-session";
import { type LaneAgent } from "./lane-agent";
import type { MachineRunReservation } from "./scheduler-admission";
import { closeAcpLaneState, type AcpLaneState } from "./acp-lane-session";
import { createLeaseWatch } from "./lane-leases";
import { type LaneProviderRequestBridge } from "./lane-provider-requests";
import { createRunStepLog } from "./lane-steps";
import { CliReadError } from "./hooks/hook-io";
import {
	type WorkAttempt,
	RestartResumeFallback,
	RestartSessionLost,
	runnerFailure,
	type Receipt,
	notBeforeRetryAt,
	admissionRetryAt,
	retainsInterruptedWork,
	isSettlementOutcome,
	attemptEnded,
} from "./lane-receipts";
import { type PollWorkReads, type DispatchItem } from "./lane-dispatch-skips";
import { checkoutProgress, retainedCheckout } from "./lane-worktree";
import { leaseWritesStopped } from "./runner-leases";
import {
	WorkRevisedDuringPreparationError,
	RunnerStoppingError,
} from "./runner-admission";
import { RunnerIdentityApprovalError } from "./tick-admission";
import { selectProviderRoute } from "./run-provider-route";
import { prepareRunCheckout } from "./run-checkout";
import { launchRunAgent } from "./run-agent-launch";
import { steerRun } from "./run-steering";
import { settleRun } from "./run-settlement";
import type { WorkRunner } from "./work-runner";
import { reassignRoutedWork, failOver } from "./runner-reassignment";
import { operatorUserId } from "./runner-waits";
import {
	devinStatus,
	t3Availability,
	stopExpiredT3,
} from "./runner-availability";

/** The candidate and receipt a run is prepared from. */
export type PreparedRunInput = {
	candidate: DispatchItem;
	reservation: MachineRunReservation;
	previous?: Receipt;
	adopt?: WorkAttempt;
	reads?: PollWorkReads;
	path: string;
	adopted: Receipt | undefined;
	pendingTurnEnd: Receipt["pendingTurnEnd"];
	savedResult: boolean;
	interrupted: Receipt | undefined;
	receipt: Receipt;
};

/** Run state the preparation stages, error handling and cleanup share. */
export type PreparedRunState = {
	restoringSession: boolean;
	admitted: boolean;
	/** Keeps an adopted Attempt's lease alive until the run's own watch starts. */
	adoptedLease?: () => void;
	admissionSent: boolean;
	preflightPaused: boolean;
	turnEndDeferred: boolean;
	childFinished: boolean;
	recordingCommits?: Promise<void>;
	lease?: ReturnType<ReturnType<typeof createLeaseWatch>>;
	killTimer?: ReturnType<typeof setTimeout>;
	stepLog?: ReturnType<typeof createRunStepLog>;
	nativeAgent?: LaneAgent;
	ownKeyRelay?: ReturnType<typeof openCodingAttemptLocalRelay>;
	acp: AcpLaneState;
	providerRequests?: LaneProviderRequestBridge;
	stepTimer?: ReturnType<typeof setInterval>;
	stopKillTimer?: ReturnType<typeof setTimeout>;
	failureStep: string;
	sessionRecovery?: string;
	/** The agent stayed unavailable before admission; the lane waits until then. */
	agentUnavailableUntil?: number;
};

export async function prepareAndRun(
	runner: WorkRunner,
	candidate: DispatchItem,
	reservation: MachineRunReservation,
	previous?: Receipt,
	adopt?: WorkAttempt,
	reads?: PollWorkReads,
) {
	const path = runner.path(candidate);
	// Continuing a run the previous runner left mid-turn: same Attempt,
	// same native session, same checkout.
	const adopted =
		adopt && previous?.attemptId === adopt.id ? previous : undefined;
	const pendingTurnEnd = adopted?.pendingTurnEnd;
	const savedResult =
		adopted?.phase === "settling" && isSettlementOutcome(adopted.outcome);
	const interrupted =
		previous &&
		previous.itemId === candidate.id &&
		previous.version === candidate.version &&
		retainsInterruptedWork(previous) &&
		previous.repo &&
		(previous.repoFree || runner.deps.hasRepository(previous.repo)) &&
		resolve(previous.repo).startsWith(resolve(runner.directory, "runs") + sep)
			? previous
			: undefined;
	const receipt: Receipt = {
		itemId: candidate.id,
		title: candidate.title,
		version: candidate.version,
		phase: "preparing",
		machineReservation: reservation.token,
		decisionResponseId:
			isRecord(candidate.metadata?.decisionContinuation) &&
			typeof candidate.metadata.decisionContinuation.responseId === "string"
				? candidate.metadata.decisionContinuation.responseId
				: undefined,
		nativeResumeCount: previous?.nativeResumeCount,
		admissionState: previous?.admissionState ?? "not_sent",
		...retainedCheckout(
			runner.directory,
			candidate,
			previous,
			runner.deps.hasRepository,
		),
		...(adopted
			? {
					phase: "admitted" as const,
					admissionState: "admitted" as const,
					attemptId: adopted.attemptId,
					sessionRecovery: adopted.sessionRecovery,
					firstTurnPending: adopted.firstTurnPending,
					session: adopted.session,
					acpSessionId: adopted.acpSessionId,
					executorKey: adopted.executorKey,
					model: adopted.model,
					nativeAgentTurn: adopted.nativeAgentTurn,
					pendingTurnEnd,
					pushConflictFollowUps: adopted.pushConflictFollowUps,
					resultCorrectionRequested: adopted.resultCorrectionRequested,
					unfinishedTurnFollowUp: adopted.unfinishedTurnFollowUp,
					answerBeforeResultCorrection: adopted.answerBeforeResultCorrection,
					tediTurn: adopted.tediTurn,
					...(adopted.session?.startsWith("t3:")
						? {
								t3Turn: adopted.t3Turn,
								limitState: adopted.limitState,
								limits: adopted.limits,
							}
						: {}),
					repo: adopted.repo,
					sourceRepo: adopted.sourceRepo,
					baseCommit: adopted.baseCommit,
					unpushedCommits: adopted.unpushedCommits,
					unpushedReason: adopted.unpushedReason,
					stepSeq: adopted.stepSeq,
					pricing: adopted.pricing,
					quotaBefore: adopted.quotaBefore,
					planUsageAtStart: adopted.planUsageAtStart,
					quotaStartedAt: adopted.quotaStartedAt,
					inheritedProviderSession: adopted.inheritedProviderSession,
					subscriptionUsage: adopted.subscriptionUsage,
					subscriptionShareUsd: adopted.subscriptionShareUsd,
					...(adopted.estimatedCostUsd !== undefined
						? { estimatedCostUsd: adopted.estimatedCostUsd }
						: {}),
					...(adopted.telemetry ? { telemetry: adopted.telemetry } : {}),
					...(adopted.runnerSample
						? { runnerSample: adopted.runnerSample }
						: {}),
					...(adopted.nativeActivity
						? { nativeActivity: adopted.nativeActivity }
						: {}),
				}
			: {}),
	};
	// Restore registration for a saved result without replaying its turn.
	if (savedResult)
		Object.assign(receipt, adopted, {
			machineReservation: reservation.token,
		});
	const laneState: PreparedRunState = {
		restoringSession: false,
		admitted: !!adopted,
		admissionSent: false,
		preflightPaused: false,
		turnEndDeferred: false,
		childFinished: false,
		acp: {},
		failureStep: "preparation",
	};
	try {
		const routed = await selectProviderRoute(
			runProviderRouteHost(runner),
			laneState,
			{
				candidate,
				reservation,
				previous,
				adopt,
				reads,
				path,
				adopted,
				pendingTurnEnd,
				savedResult,
				interrupted,
				receipt,
			},
		);
		if (!routed) return;
		const checkout = await prepareRunCheckout(
			runCheckoutHost(runner),
			laneState,
			routed,
		);
		if (!checkout) return;
		if (
			!savedResult &&
			runner.offers.routeBackoff(
				routed.item,
				routed.executor,
				routed.selection.model,
			)
		) {
			laneState.preflightPaused = true;
			return;
		}
		const launched = await launchRunAgent(
			runAgentLaunchHost(runner),
			laneState,
			checkout,
		);
		if (!launched) return;
		const steered = await steerRun(
			runSteeringHost(runner),
			laneState,
			launched,
		);
		if (!steered) return;
		await settleRun(runSettlementHost(runner), laneState, steered);
	} catch (error) {
		if (laneState.restoringSession) {
			receipt.note = ("Session recovery interrupted: " + String(error)).slice(
				0,
				1800,
			);
			runner.log("restart-resume-fallback", candidate.id, receipt.note);
			// Only the original executor can settle. A missing credential may
			// also prevent this last write. Never retry under another identity.
			if (
				!receipt.leaseRejected &&
				receipt.sessionRecovery === "attempted" &&
				receipt.executorKey === adopted?.executorKey &&
				!attemptEnded(adopt!)
			) {
				receipt.phase = "settling";
				receipt.interrupted = true;
				receipt.outcome = "expired";
				delete receipt.pendingCommitProof;
				delete receipt.laneResult;
				await runner.settlement
					.settle(receipt)
					.catch((failure) =>
						runner.log(
							"interruption-settlement-failed",
							candidate.id,
							String(failure),
						),
					);
			}
			runner.leases.rejectLease(receipt);
			return;
		}
		if (error instanceof RestartSessionLost && laneState.admitted) {
			// Ends as interrupted, so the next Attempt can reuse this checkout.
			receipt.interrupted = true;
			receipt.outcome = "expired";
			const progress = receipt.repo
				? await checkoutProgress(receipt.repo, receipt.baseCommit)
				: "";
			receipt.note = [
				error.message + ".",
				`Checkout: ${receipt.repo}.`,
				progress,
				"Read this Work's latest progress comments before continuing.",
			]
				.filter(Boolean)
				.join(" ")
				.slice(0, 1800);
			runner.log("restart-session-lost", candidate.id, receipt.note);
			return;
		}
		if (error instanceof RunnerStoppingError && laneState.admitted) {
			// Leave the live fence and checkout for the replacement runner.
			laneState.preflightPaused = true;
			runner.log(
				"restart-handoff",
				candidate.id,
				`Retained Attempt ${receipt.attemptId}`,
			);
			return;
		}
		if (error instanceof RunnerIdentityApprovalError) {
			receipt.note = error.message;
			await failOver(runner, candidate, error);
			return;
		}
		if (
			error instanceof CliReadError &&
			error.code === "WORK_WRITE_CLIENT_BUG"
		) {
			laneState.preflightPaused = true;
			receipt.note = error.message;
			runner.log("work-write-client-bug", candidate.id, error.message);
			return;
		}
		if (
			error instanceof AgentTurnUnconfirmedError &&
			(laneState.admitted || !laneState.admissionSent)
		) {
			laneState.preflightPaused = true;
			receipt.note = error.message;
			runner.log("t3-turn-unconfirmed", candidate.id, error.message);
			if (laneState.admitted && receipt.t3Turn) runner.save(path, receipt);
			return;
		}
		if (error instanceof LocalExecutorPreflightError) {
			laneState.preflightPaused = true;
			runner.logSkipped(candidate, error.message);
			if (adopted) {
				receipt.phase = "admitted";
				delete receipt.outcome;
				receipt.note = String(error).slice(0, 1800);
				runner.log("restart-resume-paused", candidate.id, receipt.note);
			}
			return;
		}
		receipt.failure = runnerFailure(
			error,
			laneState.failureStep,
			typeof receipt.routing?.configuredModel === "string"
				? receipt.routing.configuredModel
				: undefined,
		);
		if (receipt.failure.detail)
			receipt.note = `${receipt.failure.detail} ${receipt.note ?? ""}`.trim();
		receipt.outcome = receipt.interrupted
			? "expired"
			: error instanceof WorkRevisedDuringPreparationError ||
				  error instanceof RunnerStoppingError
				? "cancelled"
				: "failed";
		if (
			!laneState.admitted &&
			laneState.admissionSent &&
			receipt.admissionState === "unknown" &&
			error instanceof CliReadError &&
			([400, 401, 403, 409, 422, 429].includes(error.status ?? 0) ||
				[
					"BAD_REQUEST",
					"UNAUTHORIZED",
					"FORBIDDEN",
					"CONFLICT",
					"EXTERNAL_AGENT_IDENTITY_REQUIRED",
				].includes(error.code ?? ""))
		)
			receipt.admissionState = "rejected";
		receipt.note = String(error).slice(0, 1800);
		const unavailableWait =
			!laneState.admitted &&
			!laneState.admissionSent &&
			(laneState.agentUnavailableUntil ?? 0) > Date.now();
		const admissionRefusal =
			(laneState.admissionSent && /\bNOT_ELIGIBLE\b/.test(String(error))) ||
			(error instanceof Error &&
				/^(Admission not ready:|Complete Attempt history is unavailable)/.test(
					error.message,
				));
		if (
			!laneState.admitted &&
			!laneState.admissionSent &&
			!admissionRefusal &&
			!(receipt.routing?.tier && error instanceof LocalExecutorCapacityError) &&
			!(error instanceof WorkRevisedDuringPreparationError) &&
			!(error instanceof RunnerStoppingError) &&
			// A busy agent already paused its lane after its own retries; the
			// Work is not broken, so it is not backed off on top of that.
			!(error instanceof AgentUnavailable)
		) {
			const sameFailure =
				previous?.preparationFailure?.message === receipt.note;
			if (unavailableWait) {
				// The lane's one logged wait covers this Work: it is retried
				// when the pause ends and gains no backoff of its own.
				receipt.preparationFailure = {
					message: receipt.note,
					count: sameFailure ? previous!.preparationFailure!.count : 1,
					retryAt: laneState.agentUnavailableUntil!,
				};
			} else {
				const count = sameFailure ? previous!.preparationFailure!.count + 1 : 1;
				receipt.preparationFailure = {
					message: receipt.note,
					count,
					retryAt:
						Date.now() +
						Math.min(60 * 60_000, 60_000 * 2 ** Math.min(count - 1, 6)),
				};
				runner.log(
					"preparation-deferred",
					candidate.id,
					`Preparation failed ${count} time(s) the same way; retry after ${new Date(receipt.preparationFailure.retryAt).toISOString()}: ${receipt.note}`,
				);
			}
		}
		if (!laneState.admitted && admissionRefusal) {
			receipt.admissionRefusals = (previous?.admissionRefusals ?? 0) + 1;
			const backoff = admissionRetryAt(receipt.admissionRefusals);
			receipt.admissionRetryAt = receipt.notBeforeDeferred
				? notBeforeRetryAt(receipt.note ?? "", backoff)
				: backoff;
		}
		if (
			!laneState.admitted &&
			!receipt.notBeforeDeferred &&
			!(error instanceof WorkRevisedDuringPreparationError) &&
			!(error instanceof RunnerStoppingError) &&
			!(error instanceof RestartResumeFallback)
		)
			runner.events.admissionErrors.set(
				candidate.id,
				receipt.note ?? String(error),
			);
		if (unavailableWait) return;
		runner.log(
			error instanceof WorkRevisedDuringPreparationError ||
				error instanceof RunnerStoppingError
				? "superseded"
				: error instanceof RestartResumeFallback
					? "restart-resume-fallback"
					: receipt.notBeforeDeferred
						? "not-before-deferred"
						: "skipped-or-failed",
			candidate.id,
			receipt.note,
		);
	} finally {
		laneState.providerRequests?.close("attempt_ended");
		laneState.ownKeyRelay?.close();
		await laneState.nativeAgent?.close();
		await closeAcpLaneState(laneState.acp);
		laneState.adoptedLease?.();
		laneState.childFinished = true;
		runner.finishPreparation(candidate.id);
		laneState.lease?.update({ spawned: false });
		if (laneState.killTimer) clearTimeout(laneState.killTimer);
		if (laneState.stepTimer) clearInterval(laneState.stepTimer);
		if (laneState.stopKillTimer) clearTimeout(laneState.stopKillTimer);
		if (receipt.attemptId && runner.releasedAttempts.has(receipt.attemptId)) {
			laneState.lease?.stop();
			return;
		}
		const stop =
			laneState.lease?.stop ??
			(laneState.admitted && !receipt.interrupted
				? runner.leases.keepLease(receipt)
				: undefined);
		try {
			if (
				laneState.admitted &&
				laneState.stepLog &&
				!leaseWritesStopped(receipt) &&
				!laneState.preflightPaused &&
				!laneState.turnEndDeferred
			) {
				laneState.stepLog.add(
					"finished",
					`Agent run ended: ${receipt.outcome}`,
				);
				// The turn-end message check is complete. A best-effort progress
				// write must never hold the terminal receipt or its settlement.
				void laneState.stepLog
					.finish()
					.catch((error) =>
						runner.log(
							"run-steps-failed",
							candidate.id,
							String(error).slice(0, 400),
						),
					);
			}
			await laneState.recordingCommits;
			if (laneState.admitted && !laneState.turnEndDeferred)
				await runner.recordUnpushedCommits(receipt);
		} finally {
			stop?.();
		}
		if (receipt.leaseRejected) {
			runner.leases.releaseExpired(receipt, true);
			return;
		}
		if (laneState.admitted && receipt.sessionRecovery === "pending") {
			if (!savedResult) {
				receipt.phase = "admitted";
				delete receipt.outcome;
				delete receipt.interrupted;
				delete receipt.pendingCommitProof;
			}
			runner.save(path, receipt);
			return;
		}
		if (
			laneState.admitted &&
			!laneState.preflightPaused &&
			!laneState.turnEndDeferred
		) {
			if (!isSettlementOutcome(receipt.outcome)) {
				receipt.outcome = receipt.interrupted ? "expired" : "failed";
				receipt.failure ??= {
					category: "runner_error",
					step: laneState.failureStep,
					source: "runner",
				};
				receipt.note =
					receipt.note ||
					"Run ended without a terminal outcome; local work retained";
			}
			receipt.phase = "settling";
			// The same atomic receipt save now carries the terminal outcome.
			if (receipt.nativeAgentTurn?.terminal) delete receipt.nativeAgentTurn;
			runner.save(path, receipt);
			await runner.settlement.settle(receipt);
		} else if (
			laneState.admitted &&
			(laneState.preflightPaused || laneState.turnEndDeferred)
		) {
			// Preserve the admitted Attempt without entering settling or
			// invoking settlement without an outcome.
			receipt.phase = "admitted";
			delete receipt.outcome;
			if (laneState.turnEndDeferred) {
				// Resume needs the live-attempt receipt shape: no pending
				// proof and no terminal outcome.
				delete receipt.pendingCommitProof;
				delete receipt.failure;
			}
			runner.save(path, receipt);
		} else if (
			receipt.phase !== "settled" &&
			(!laneState.preflightPaused || receipt.session)
		) {
			receipt.phase = "deferred";
			if (!laneState.admissionSent && interrupted) {
				// Keep correlation only; a fresh admission still owns the next lease and PID.
				Object.assign(receipt, {
					repo: interrupted.repo,
					sourceRepo: interrupted.sourceRepo,
					baseCommit: interrupted.baseCommit,
					session: interrupted.session,
					executorKey: interrupted.executorKey,
					attemptId: interrupted.attemptId,
					retainedAttemptId: interrupted.retainedAttemptId,
					admissionState: interrupted.admissionState,
					processIdentity: interrupted.processIdentity,
					outcome: interrupted.outcome,
					transportInterrupted: interrupted.transportInterrupted,
					laneResult: interrupted.laneResult,
				});
			}
		}
		if (receipt.admissionState === "unknown" && !runner.stopping) {
			try {
				await runner.recovery.resolveUnknownAdmission(receipt);
			} catch (error) {
				// Retain the recovered fence so the next pass retries settlement.
				runner.log(
					"admission-recovery-deferred",
					receipt.itemId,
					String(error),
				);
			}
		}
		if (!laneState.preflightPaused && !laneState.turnEndDeferred)
			runner.maintenance.scheduleCleanup(receipt, true);
		// A pre-flight pause before preparation has no receipt to update.
		if (!laneState.preflightPaused || receipt.session)
			runner.save(path, receipt);
	}
}

export function runProviderRouteHost(runner: WorkRunner) {
	return {
		admission: runner.admission,
		archiveEndedRun: runner.recovery.archiveEndedRun,
		get availability() {
			return runner.availability;
		},
		call: runner.call,
		get configuredProbes() {
			return runner.configuredProbes;
		},
		devinStatus: devinStatus.bind(undefined, runner),
		identityApproval: runner.identityApproval.bind(runner),
		get isCoordinated() {
			return runner.isCoordinated;
		},
		leases: runner.leases,
		log: runner.log,
		logSkipped: runner.logSkipped.bind(runner),
		needsProjectFolder: runner.needsProjectFolder.bind(runner),
		offers: runner.offers,
		get options() {
			return runner.options;
		},
		get organizationPolicy() {
			return runner.organizationPolicy;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		placement: runner.placement,
		get postedChoices() {
			return runner.postedChoices;
		},
		proof: runner.proof,
		reassignRoutedWork: reassignRoutedWork.bind(undefined, runner),
		get releasedAttempts() {
			return runner.releasedAttempts;
		},
		get routedSelections() {
			return runner.routedSelections;
		},
		routing: runner.routing,
		save: runner.save.bind(runner),
		sourceFor: runner.sourceFor.bind(runner),
		t3Availability: t3Availability.bind(undefined, runner),
	};
}

export function runCheckoutHost(runner: WorkRunner) {
	return {
		get deps() {
			return runner.deps;
		},
		get directory() {
			return runner.directory;
		},
		log: runner.log,
		offers: runner.offers,
		get options() {
			return runner.options;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get reportedMissingCheckouts() {
			return runner.reportedMissingCheckouts;
		},
		rules: runner.rules,
		stopExpiredT3,
	};
}

export function runAgentLaunchHost(runner: WorkRunner) {
	return {
		admission: runner.admission,
		get budgets() {
			return runner.budgets;
		},
		call: runner.call,
		get deps() {
			return runner.deps;
		},
		get directory() {
			return runner.directory;
		},
		finishPreparation: runner.finishPreparation.bind(runner),
		identityApproval: runner.identityApproval.bind(runner),
		get identityApprovals() {
			return runner.identityApprovals;
		},
		get identityRecheckAt() {
			return runner.identityRecheckAt;
		},
		set identityRecheckAt(value) {
			runner.identityRecheckAt = value;
		},
		get identityRegistration() {
			return runner.identityRegistration;
		},
		leases: runner.leases,
		log: runner.log,
		offers: runner.offers,
		get organizationPolicy() {
			return runner.organizationPolicy;
		},
		get ownToolUnavailableSince() {
			return runner.ownToolUnavailableSince;
		},
		set ownToolUnavailableSince(value) {
			runner.ownToolUnavailableSince = value;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get policy() {
			return runner.policy;
		},
		recordLimit: runner.recordLimit.bind(runner),
		recordUnpushedCommits: runner.recordUnpushedCommits.bind(runner),
		save: runner.save.bind(runner),
		saveBudgets: runner.saveBudgets.bind(runner),
		get stopping() {
			return runner.stopping;
		},
		get watchLease() {
			return runner.watchLease;
		},
	};
}

export function runSteeringHost(runner: WorkRunner) {
	return {
		get budgets() {
			return runner.budgets;
		},
		call: runner.call,
		get deps() {
			return runner.deps;
		},
		log: runner.log,
		offers: runner.offers,
		operatorUserId: operatorUserId.bind(undefined, runner),
		get options() {
			return runner.options;
		},
		get organizationPolicy() {
			return runner.organizationPolicy;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get pollMessages() {
			return runner.pollMessages;
		},
		get reportInspection() {
			return runner.reportInspection;
		},
		get running() {
			return runner.running;
		},
		save: runner.save.bind(runner),
		get sendSteps() {
			return runner.sendSteps;
		},
		get stopping() {
			return runner.stopping;
		},
	};
}

export function runSettlementHost(runner: WorkRunner) {
	return {
		get budgets() {
			return runner.budgets;
		},
		call: runner.call,
		captureIdentityLater: runner.captureIdentityLater.bind(runner),
		get deps() {
			return runner.deps;
		},
		get directory() {
			return runner.directory;
		},
		log: runner.log,
		offers: runner.offers,
		get options() {
			return runner.options;
		},
		get ownerEnv() {
			return runner.ownerEnv;
		},
		get queue() {
			return runner.queue;
		},
		get receipts() {
			return runner.receipts;
		},
		recordTurnRefusal: runner.recordTurnRefusal.bind(runner),
		get releasedAttempts() {
			return runner.releasedAttempts;
		},
		save: runner.save.bind(runner),
		saveBudgets: runner.saveBudgets.bind(runner),
		get stopping() {
			return runner.stopping;
		},
		turnEndRetryDelayMs: runner.recovery.turnEndRetryDelayMs,
	};
}
