import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { KernelWriteApprovalDecision } from "@tedix/api-contract/utils/kernel-write-approval";
import {
	kernelRunStatusToSubmissionOutcome,
	settleKernelSubmission,
} from "../../../kernel/runtime-submission-bridge";
import type { KernelTurnStageTimings } from "../../../kernel/turn-stage-timings";
import type { BillingPolicyDenialCode } from "./billing-reservation";
import type { KernelExecutionAttempt } from "./gateway-attribution";
import type { KernelResult } from "./kernel-types";
import { recordKernelTraceEvidence } from "./kernel-trace-recording";
import { runPreMaterializeCancelGate } from "./pre-materialize-cancel-gate";
import type { KernelRouteAttempt } from "./route-planner-types";
import { nonNullRecord } from "./runtime-shared";
import type { runTurnDelegationPhase } from "./turn-delegation-phase";
import {
	buildTurnBodyEvidence,
	describeTurnSettlement,
} from "./turn-settle-evidence";
import { startTurnSettlementLearning } from "./turn-settle-learning";
import { persistTurnLedger } from "./turn-settle-ledger";
import { buildTurnLedgerMetadata } from "./turn-settle-ledger-metadata";
import { runTurnSettlementNotifications } from "./turn-settle-notifications";
import {
	readTurnSettlementInputs,
	summarizeTurnSettlementUsage,
} from "./turn-settle-usage";
import type { prepareTurnTerminalEvidence } from "./turn-terminal-evidence";
import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import type { DirectKernelWriteInput } from "./write-direct";
import type {
	KernelWriteProposal,
	KernelWriteProposalDeclined,
} from "./write-proposal";

export type TurnSettlementOptions = {
	stageTimings: KernelTurnStageTimings;
	kernelResult: KernelResult | null;
	homePlan: HomePlan | null;
	observeOnly: boolean;
	executionAttempts: KernelExecutionAttempt[];
	routeAttempts: KernelRouteAttempt[];
	billingDenialCode: BillingPolicyDenialCode | null;
	residencyDenialMessage: string | null;
	answerIncomplete: boolean;
	/** The organization's own key or gateway failed; what the person reads. */
	ownProviderMessage: string | null;
	pendingDelegationRunId: string | null;
	evidence: ReturnType<typeof prepareTurnTerminalEvidence>;
	delegation: Awaited<ReturnType<typeof runTurnDelegationPhase>>;
	write: {
		writeProposal: KernelWriteProposal | null;
		writeApprovalRequestId: string | null;
		preparedAutoWrite?: Pick<
			DirectKernelWriteInput,
			"approval" | "requestedAudit"
		>;
		writeProposalActive: boolean;
		writeApprovalDecision: KernelWriteApprovalDecision | null;
		writeWillAutoResolve: boolean;
		declinedRecord: KernelWriteProposalDeclined | null;
	};
	modelUnavailable: boolean;
	routeRetryScheduled: boolean;
	routeRetryAt: string | null;
	assistantContent: string;
};

export async function settleKernelTurn(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
) {
	const {
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		createdAt,
		assistantAt,
		completedAt,
		runRowMetadata,
		runtimeMetadata,
	} = input;
	const {
		stageTimings,
		kernelResult,
		homePlan,
		modelUnavailable,
		routeRetryScheduled,
		assistantContent,
	} = options;
	const { routerVersion } = options.evidence;
	const {
		delegationDeferred,
		autoDispatch,
		autoDispatchSucceeded,
		autoDispatchFailed,
		autoDelegatedTediId,
		autoChildRunId,
		canceledBeforeDispatch,
	} = options.delegation;
	const settlement = describeTurnSettlement(deps, input, options);
	const {
		requiresApproval,
		dispatchAwareStatus,
		dispatchAwareProgress,
		settledAt,
		dispatchAwareCompletedAt,
		dispatchWorkOrder,
	} = settlement;
	const settlementInputs = await readTurnSettlementInputs(deps, input, options);
	const [, , currentRun] = settlementInputs;
	const usage = summarizeTurnSettlementUsage(runId, options, settlementInputs);
	const { kernelHarnessVersion, traceBundleId } = usage;
	const body = buildTurnBodyEvidence(input, options, settlement, usage);
	const { bodyExecutionResult } = body;
	const ledgerMetadata = buildTurnLedgerMetadata(
		input,
		options,
		settlement,
		usage,
		body,
	);
	const { turnRunMetadata } = ledgerMetadata;
	const currentRunMetadata = asRecord(currentRun?.metadata);
	const currentRunStatus =
		typeof currentRun?.status === "string" ? currentRun.status : null;
	const preMaterializeCanceled = await runPreMaterializeCancelGate({
		deps,
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		createdAt,
		assistantAt,
		completedAt,
		homePlan: input.homePlan,
		runRowMetadata,
		runtimeMetadata,
		canceledBeforeDispatch,
		currentRunStatus,
		currentRunMetadata,
		autoDispatchSucceeded,
		autoDelegatedTediId,
		autoChildRunId,
		autoDispatch,
	});
	if (preMaterializeCanceled) return preMaterializeCanceled;
	if (routeRetryScheduled) {
		// Persist the SDK alarm before advertising a queued retry. Its callback
		// claims only this queued run, so cancellation always wins.
		await deps.scheduleRouteRedrive!(input);
	}
	const ledger = await persistTurnLedger(
		deps,
		input,
		options,
		settlement,
		usage,
		ledgerMetadata,
		currentRunMetadata,
	);
	const { assistantEvent, terminalEvent, mergedTurnRunMetadata } = ledger;

	const { holdAfterSettle, heldAfterSettle } = startTurnSettlementLearning(
		deps,
		input,
		options,
	);
	const writeAutoResolveResult = await runTurnSettlementNotifications(
		deps,
		input,
		options,
		ledger,
	);
	// Trace evidence (R2 folder + D1 bundle index) is read by later harness
	// views, never by the settled answer or the client's next read — held, not
	// awaited.
	if (kernelHarnessVersion && traceBundleId && deps.recordKernelTraceBundle) {
		const traceWork = recordKernelTraceEvidence({
			kernelHarnessVersion,
			traceBundleId,
			recordKernelTraceBundle: deps.recordKernelTraceBundle,
			writeKernelTraceBundle: deps.writeKernelTraceBundle,
			errorMessage: deps.errorMessage,
			organizationId,
			conversationId,
			runId,
			createdAt: completedAt,
			assistantEventId: assistantEvent.id,
			terminalEventId: terminalEvent.id,
			runRowMetadata,
			kernelResult,
			assistantContent,
			bodyExecutionResult,
			outcome: requiresApproval ? "escalated" : "success",
			routerVersion,
			contextManifest: turnRunMetadata.contextManifest ?? {},
		});
		holdAfterSettle("trace_evidence_record_failed", traceWork);
	}
	// Reconcile the auxiliary submission ledger only after the operator-visible
	// transcript is durable. Submission settlement is fail-soft, multi-step
	// (reserve → finalize → `submission.settled`, stamped with the wall clock,
	// so it stays last in the stream) and can contend on D1; it must never
	// hold the answer behind it. Non-terminal kernel statuses leave the
	// submission in flight as before.
	const submissionOutcome = kernelRunStatusToSubmissionOutcome(
		writeAutoResolveResult?.finalStatus ?? dispatchAwareStatus,
	);
	if (submissionOutcome) {
		// Held, not awaited: the multi-step submission settle measured 0.7-0.8 s
		// of D1 round trips between the terminal write and the answer leaving
		// (stage marks settleWriteEnded → turnEnded). The run row and the
		// transcript are already terminal; `submission.settled` still lands
		// last because it starts after them.
		holdAfterSettle(
			"submission_settle_failed",
			settleKernelSubmission(deps.db, {
				runId,
				organizationId,
				conversationId,
				outcome: submissionOutcome,
			}),
		);
	}
	// No holder was injected: the turn body itself keeps the post-settlement
	// work alive (each promise is already caught above).
	if (heldAfterSettle.length > 0) await Promise.all(heldAfterSettle);
	// When a trusted write auto-resolved in-turn, the settle hook transitioned the
	// run past requires_approval to its terminal state — reflect that in the
	// returned snapshot so the immediate response isn't a stale "requires_approval".
	// (Fail-soft: no clean execution ⇒ the parked snapshot stands and a human card
	// remains.)
	const autoResolvedStatus =
		writeAutoResolveResult?.executed && writeAutoResolveResult.finalStatus
			? writeAutoResolveResult.finalStatus
			: null;
	const effectiveStatus: TediRunStatus =
		autoResolvedStatus ?? dispatchAwareStatus;
	const effectiveCompletedAt = autoResolvedStatus
		? settledAt
		: dispatchAwareCompletedAt;
	const replyEvent = writeAutoResolveResult?.assistantEvent ?? assistantEvent;
	const replyContent =
		typeof replyEvent.payload?.content === "string"
			? replyEvent.payload.content
			: assistantContent;
	const run: HomeRun = {
		id: runId,
		organizationId,
		conversationId,
		status: effectiveStatus,
		inputMessageId: userMessageId,
		outputMessageId: replyEvent.messageId ?? assistantMessageId,
		delegatedTediId: autoDelegatedTediId,
		childRunId: autoChildRunId,
		runtime: {
			backend: KERNEL_RUNTIME_BACKEND,
			externalId: runId,
			metadata: {
				...runtimeMetadata,
				childConversationId: autoDispatch?.childConversationId,
				delegationStatus: autoDispatch?.status,
				delegationError: autoDispatch?.error,
				delegationWorkOrder: dispatchWorkOrder,
			},
		},
		startedAt: createdAt,
		completedAt: effectiveCompletedAt,
		createdAt,
		updatedAt: settledAt,
		metadata: writeAutoResolveResult?.assistantEvent
			? {
					...mergedTurnRunMetadata,
					kernelRoute: {
						...nonNullRecord(mergedTurnRunMetadata.kernelRoute),
						answer: replyContent,
					},
				}
			: mergedTurnRunMetadata,
		progress: dispatchAwareProgress,
	};
	stageTimings.mark("turnEnded");
	return {
		idempotencyKey: runId,
		conversationId,
		status:
			autoResolvedStatus === "completed" || autoResolvedStatus === "failed"
				? autoResolvedStatus
				: modelUnavailable
					? routeRetryScheduled
						? ("queued" as const)
						: ("failed" as const)
					: requiresApproval
						? ("requires_approval" as const)
						: autoDispatchSucceeded || delegationDeferred
							? ("queued" as const)
							: autoDispatchFailed
								? ("failed" as const)
								: // Only an undispatched delegate route waits for a tedi
									// choice; every other settled route is a finished turn.
									kernelResult?.route?.routeKind === "delegate_tedi"
									? ("needs_delegation" as const)
									: ("completed" as const),
		run,
		homePlan: homePlan ?? undefined,
		assistantMessage: {
			id: replyEvent.messageId ?? assistantMessageId,
			organizationId,
			conversationId,
			runId,
			role: "assistant" as const,
			status: "completed" as const,
			content: replyContent,
			runtime: replyEvent.runtime,
			createdAt: replyEvent.createdAt,
			startedAt: replyEvent.createdAt,
			completedAt: run.completedAt,
			metadata: replyEvent.payload,
		},
		error: undefined,
	};
}
