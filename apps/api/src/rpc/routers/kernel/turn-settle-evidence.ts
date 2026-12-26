import type { BodyExecutionResult } from "@tedix/api-contract/schemas/body-execution";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { buildBodyExecutionResult } from "@tedix/api-contract/utils/body-execution-result";
import type { KernelTurnType } from "../../../kernel/turn-stage-timings";
import type { TurnSettlementUsage } from "./turn-settle-usage";
import { durationMs, summaryExcerpt } from "./turn-terminal-evidence";
import type { TurnSettlementOptions } from "./turn-terminal-metadata";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

export function describeTurnSettlement(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
) {
	const { delegationWorkOrder } = input;
	const {
		kernelResult,
		homePlan,
		modelUnavailable,
		routeRetryScheduled,
		observeOnly,
	} = options;
	const {
		delegationApprovalActive,
		autoDispatchSucceeded,
		delegationDeferred,
		autoDispatchFailed,
		autoDelegation,
	} = options.delegation;
	const { writeProposalActive } = options.write;
	const requiresApproval =
		Boolean(homePlan) || writeProposalActive || delegationApprovalActive;
	const dispatchAwareStatus: TediRunStatus = modelUnavailable
		? routeRetryScheduled
			? "queued"
			: "failed"
		: requiresApproval
			? "requires_approval"
			: autoDispatchSucceeded || delegationDeferred
				? "queued"
				: autoDispatchFailed
					? "failed"
					: "completed";
	const dispatchAwareProgress = deps.homeRunProgress({
		eventCount: autoDispatchSucceeded ? 1 : 0,
		status: dispatchAwareStatus,
	});
	// Real terminal wall clock. The persist-first `completedAt` argument is a
	// +2ms ordering placeholder minted before the asynchronous turn body starts;
	// exposing it as the run completion timestamp made an 11s turn look like a
	// 2ms turn even though bodyExecutionResult carried the correct duration.
	const settledAt = deps.nowIso();
	const dispatchAwareCompletedAt =
		dispatchAwareStatus === "queued" ||
		dispatchAwareStatus === "requires_approval"
			? null
			: settledAt;
	const dispatchWorkOrder = autoDelegation?.workOrder ?? delegationWorkOrder;
	// A Home answer is a finished turn: nothing is queued, parked or waiting on
	// a delegation choice. Every other settled-but-undispatched route (a
	// delegate recommendation the router could not dispatch, a handoff
	// suggestion, a human question) keeps the needs_delegation sentinel.
	const answeredInHome = kernelResult?.route?.routeKind === "answer_in_home";
	const terminalPayloadStatus = modelUnavailable
		? routeRetryScheduled
			? "queued"
			: "failed"
		: observeOnly
			? "completed"
			: requiresApproval
				? "requires_approval"
				: autoDispatchSucceeded || delegationDeferred
					? "queued"
					: autoDispatchFailed
						? "failed"
						: answeredInHome
							? "completed"
							: "needs_delegation";
	return {
		requiresApproval,
		dispatchAwareStatus,
		dispatchAwareProgress,
		settledAt,
		dispatchAwareCompletedAt,
		dispatchWorkOrder,
		answeredInHome,
		terminalPayloadStatus,
	};
}

export type TurnSettlementEvidence = ReturnType<typeof describeTurnSettlement>;

export function buildTurnBodyEvidence(
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
	settlement: TurnSettlementEvidence,
	usage: TurnSettlementUsage,
) {
	const { runId, organizationId, conversationId, createdAt } = input;
	const {
		kernelResult,
		homePlan,
		modelUnavailable,
		routeRetryScheduled,
		billingDenialCode,
		residencyDenialMessage,
		answerIncomplete,
		ownProviderMessage,
		assistantContent,
	} = options;
	const { routerVersion } = options.evidence;
	const { writeProposalActive, writeApprovalRequestId } = options.write;
	const { autoDispatch, autoDispatchFailed } = options.delegation;
	const { settledAt, dispatchAwareStatus } = settlement;
	const {
		kernelHarnessVersion,
		traceBundleId,
		routeUsage,
		modelCostUsd,
		price,
	} = usage;
	// True end-of-turn wall clock. The `createdAt`/`completedAt` inputs are
	// persist-first placeholders (createdAt + 2ms) minted by `startKernelTurn`
	// before this work ran, so deriving duration from them reported ~2ms instead
	// of the real multi-second turn. Stamp the settle moment from the injected
	// clock so body-execution `endedAt`/`durationMs` reflect actual latency.
	// Latency split by what the turn actually was: the route decision, not the
	// dispatch outcome — a delegate_tedi route whose dispatch failed still paid
	// the delegated turn's serial pre-answer work.
	const turnType: KernelTurnType =
		kernelResult?.route?.routeKind === "propose_tool_write"
			? "write_proposal"
			: kernelResult?.route?.routeKind === "delegate_tedi"
				? "delegated"
				: "answer";
	const bodyExecutionResult: BodyExecutionResult = buildBodyExecutionResult({
		id: `${runId}:body-execution-result`,
		bodyKind: "kernel",
		status: modelUnavailable
			? routeRetryScheduled
				? "blocked"
				: "failed"
			: writeProposalActive || homePlan
				? "blocked"
				: autoDispatchFailed
					? "failed"
					: "completed",
		runId,
		tediId: null,
		orgId: organizationId,
		conversationId,
		sessionKey: conversationId,
		harnessVersionId: kernelHarnessVersion?.id ?? null,
		traceBundleId,
		startedAt: createdAt,
		endedAt: settledAt,
		durationMs: durationMs(createdAt, settledAt),
		summary: summaryExcerpt(assistantContent),
		structuredResult: {
			homeStatus: dispatchAwareStatus,
			routeKind: kernelResult?.route?.routeKind ?? null,
			routerVersion,
			harnessSubjectKind: kernelHarnessVersion?.subjectKind ?? null,
			harnessSubjectId: kernelHarnessVersion?.subjectId ?? null,
			writeProposalActive,
			autoDispatchStatus: autoDispatch?.status ?? null,
		},
		// Route-planner LLM usage/cost (null fields when the planner fell back).
		...(routeUsage ? { usage: routeUsage } : {}),
		cost: {
			billingType: "included",
			biller: "kernel",
			modelCostUsd,
			totalCostUsd: modelCostUsd,
			pricing: price.pricing,
		},
		error: modelUnavailable
			? billingDenialCode
				? {
						kind: "policy" as const,
						message:
							residencyDenialMessage ??
							`Runtime inference blocked by billing policy (${billingDenialCode})`,
						retryable: false,
					}
				: {
						kind: "model" as const,
						message: answerIncomplete
							? "Home stopped before finishing its answer"
							: (ownProviderMessage ??
								"Configured kernel model did not produce a valid route decision"),
						retryable: true,
					}
			: null,
		session: {
			beforeRef: null,
			afterRef: `kernel_runtime_runs:${runId}`,
			adapterSessionRef: null,
			clearSession: false,
		},
		approvalIds: writeApprovalRequestId ? [writeApprovalRequestId] : [],
		runtimeServices: ["kernel-runtime", "home", "mcp"],
	});
	return { turnType, bodyExecutionResult };
}
