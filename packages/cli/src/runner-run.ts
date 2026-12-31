import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolve, sep } from "node:path";
import type { AcpLaneState } from "./acp-lane-session";
import type { openCodingAttemptLocalRelay } from "./coding-attempt-local-relay";
import type { LaneAgent } from "./lane-agent";
import type { DispatchItem, PollWorkReads } from "./lane-dispatch-projection";
import type { createLeaseWatch } from "./lane-leases";
import type { LaneProviderRequestBridge } from "./lane-provider-requests";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import { retainedCheckout } from "./lane-retained-checkout";
import {
	isSettlementOutcome,
	retainsInterruptedWork,
} from "./lane-retry-state";
import type { createRunStepLog } from "./lane-steps";
import type { MachineRunReservation } from "./scheduler-admission";
import { selectProviderRoute } from "./run-provider-route";
import { prepareRunCheckout } from "./run-checkout";
import { launchRunAgent } from "./run-agent-launch";
import { steerRun } from "./run-steering";
import { settleRun } from "./run-settlement";
import type { WorkRunner } from "./work-runner";
import { earlierUsageOf } from "./runner-usage-recovery";
import { collectsPendingTurn } from "./runner-live-checkouts";
import {
	runProviderRouteHost,
	runCheckoutHost,
	runAgentLaunchHost,
	runSteeringHost,
	runSettlementHost,
} from "./runner-run-hosts";
import { finalizeRun, handleRunFailure } from "./runner-run-finalization";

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
	/**
	 * The dependency install of the run's checkout while the session is opened
	 * beside it. Admission waits for it, and the run does not end before it.
	 */
	dependencies?: Promise<void>;
	/** Keeps an adopted Attempt's lease alive until the run's own watch starts. */
	adoptedLease?: () => void;
	admissionSent: boolean;
	preflightPaused: boolean;
	turnEndDeferred: boolean;
	childFinished: boolean;
	recordingCommits?: Promise<void>;
	lease?: ReturnType<ReturnType<typeof createLeaseWatch>>;
	/** When the lease last confirmed ends, in milliseconds; 0 once it is lost. */
	leaseExpiry?: number;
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
		...(candidate.priority ? { priority: candidate.priority } : {}),
		startedAt: Date.now(),
		decisionResponseId:
			isRecord(candidate.metadata?.decisionContinuation) &&
			typeof candidate.metadata.decisionContinuation.responseId === "string"
				? candidate.metadata.decisionContinuation.responseId
				: undefined,
		nativeResumeCount: previous?.nativeResumeCount,
		admissionState: previous?.admissionState ?? "not_sent",
		liveCheckouts: previous?.liveCheckouts,
		...(previous?.itemId === candidate.id &&
		previous.version === candidate.version
			? {
					earlierUsage: adopted
						? adopted.earlierUsage
						: earlierUsageOf(previous),
				}
			: {}),
		// A run that ended before its settlement was accepted still published.
		...(previous?.itemId === candidate.id &&
		previous.tediCommit?.state === "published"
			? { tediCommit: previous.tediCommit }
			: {}),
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
					sharedAccountSlot: adopted.sharedAccountSlot,
					sessionRecovery: adopted.sessionRecovery,
					firstTurnPending: adopted.firstTurnPending,
					session: adopted.session,
					oneOffSession: adopted.oneOffSession,
					acpSessionId: adopted.acpSessionId,
					executorKey: adopted.executorKey,
					model: adopted.model,
					nativeAgentTurn: adopted.nativeAgentTurn,
					usageTurns: adopted.usageTurns,
					pendingTurnEnd,
					resumeFault: adopted.resumeFault,
					pushConflictFollowUps: adopted.pushConflictFollowUps,
					runnerPublishes: adopted.runnerPublishes,
					publishFollowUps: adopted.publishFollowUps,
					tediCommit: adopted.tediCommit,
					resultCorrectionRequested: adopted.resultCorrectionRequested,
					taskOutputCorrectionRequested: adopted.taskOutputCorrectionRequested,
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
					agentStoreAttemptId: adopted.agentStoreAttemptId,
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
	const input: PreparedRunInput = {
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
	};
	try {
		const routed = await selectProviderRoute(
			runProviderRouteHost(runner),
			laneState,
			input,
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
			!collectsPendingTurn(adopted) &&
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
		await handleRunFailure(runner, laneState, input, error);
	} finally {
		// Preserve the early exits that also override a pending exception.
		if (await finalizeRun(runner, laneState, input)) return;
	}
}
