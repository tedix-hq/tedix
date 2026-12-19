import type {
	buildTurnBodyEvidence,
	TurnSettlementEvidence,
} from "./turn-settle-evidence";
import type { TurnSettlementUsage } from "./turn-settle-usage";
import type { TurnSettlementOptions } from "./turn-terminal-metadata";
import type { KernelTurnWorkInput } from "./turn-work-contracts";
import { kernelWriteSummary } from "./write-card";

export function buildTurnLedgerMetadata(
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
	settlement: TurnSettlementEvidence,
	usage: TurnSettlementUsage,
	body: ReturnType<typeof buildTurnBodyEvidence>,
) {
	const { runId, runRowMetadata, createdAt } = input;
	const {
		modelUnavailable,
		billingDenialCode,
		routeRetryScheduled,
		routeAttempts,
		routeRetryAt,
		homePlan,
		observeOnly,
		kernelResult,
		pendingDelegationRunId,
		stageTimings,
	} = options;
	const {
		writeProposalActive,
		writeProposal,
		writeApprovalRequestId,
		writeApprovalDecision,
		writeWillAutoResolve,
		declinedRecord,
	} = options.write;
	const {
		delegationAgentReview,
		delegationApprovalExpiresAt,
		autoDelegatedTediId,
		autoChildRunId,
		autoDispatch,
		autoDelegationWorkItemId,
	} = options.delegation;
	const { routerVersion } = options.evidence;
	const { settledAt } = settlement;
	const { kernelHarnessVersion, routeUsage } = usage;
	const { turnType, bodyExecutionResult } = body;
	const routeFailure =
		modelUnavailable && !billingDenialCode
			? {
					code: "HOME_ROUTE_UNAVAILABLE",
					retryable: routeRetryScheduled,
					retryRunId: runId,
				}
			: null;
	const turnRunMetadata = {
		...runRowMetadata,
		routeFailure,
		routeAttempts: [
			...(Array.isArray(runRowMetadata.routeAttempts)
				? runRowMetadata.routeAttempts
				: []),
			...routeAttempts,
		],
		routeRetryAt,
		...(homePlan ? { homePlan } : {}),
		...(writeProposalActive && writeProposal
			? {
					approvalRequestId: writeApprovalRequestId,
					kernelWriteProposal: {
						appSlug: writeProposal.appSlug,
						toolName: writeProposal.toolName,
						summary: kernelWriteSummary(writeProposal),
						args: writeProposal.args,
						riskTier: writeProposal.riskTier,
						transport: writeProposal.transport,
					},
				}
			: {}),
		// Trusted-write gating decision (auto-resolve vs human gate) for audit.
		...(writeApprovalDecision
			? {
					kernelWriteApproval: {
						autoResolve: writeApprovalDecision.autoResolve,
						source: writeApprovalDecision.source,
						reason: writeApprovalDecision.reason,
						willAutoResolve: writeWillAutoResolve,
					},
				}
			: {}),
		// Fail-soft must not be fail-silent: when a propose_tool_write route
		// produced no card, the run records why (diagnosis without log tails).
		...(declinedRecord
			? {
					kernelWriteProposalDeclined: {
						stage: declinedRecord.stage,
						...(declinedRecord.canonicalLookup
							? { canonicalLookup: declinedRecord.canonicalLookup }
							: {}),
						...(declinedRecord.detail
							? { detail: declinedRecord.detail.slice(0, 200) }
							: {}),
					},
				}
			: {}),
		...(!observeOnly && !modelUnavailable && kernelResult?.route?.modelRef
			? { modelRef: kernelResult.route.modelRef }
			: {}),
		kernelRoute: observeOnly ? null : (kernelResult?.route ?? null),
		...(observeOnly
			? {
					kernelObservation: {
						selectedRoute: kernelResult?.route ?? null,
						outcome: kernelResult?.route
							? "effects_suppressed"
							: "observation_failed",
					},
				}
			: {}),
		kernelEvidence: null,
		...(pendingDelegationRunId ? { pendingDelegationRunId } : {}),
		// delegate_tedi authorization evidence: the constructed work order + the
		// fail-closed dispatch verdict (mode auto|needs_approval|blocked). Recorded
		// for observability + the next-slice auto-dispatch; null on non-delegation
		// turns. JSON-only — no schema change (runtime D1 metadata is a JSON bag).
		homeDelegation: observeOnly
			? null
			: kernelResult?.delegation
				? {
						...kernelResult.delegation,
						...(delegationAgentReview
							? { agentReview: delegationAgentReview }
							: {}),
						...(delegationApprovalExpiresAt
							? { expiresAt: delegationApprovalExpiresAt }
							: {}),
					}
				: null,
		...(observeOnly
			? { executionPolicy: "observe_only", effectsSuppressed: true }
			: {}),
		...(autoDelegatedTediId && autoChildRunId
			? {
					childConversationId: autoDispatch?.childConversationId ?? null,
					childRunId: autoChildRunId,
					delegatedTediId: autoDelegatedTediId,
					delegationStatus: autoDispatch?.status ?? "queued",
				}
			: {}),
		// Linkage: stamp the Work Item id so reconcile resolves it from the
		// run-metadata fast path (resolveDelegationWorkItemId), same as the
		// explicit `delegateToTediId` path. Fallback = sourceIntentId=childRunId.
		...(autoDelegationWorkItemId
			? { workItemId: autoDelegationWorkItemId }
			: {}),
		// Autonomous dispatch outcome (present only when the verdict was `auto`
		// and dispatch was attempted). Records the spawned child run id + status
		// so the operator can follow the supervised run; null on every other turn.
		...(autoDispatch
			? {
					homeAutoDispatch: {
						delegatedTediId: autoDelegatedTediId,
						childRunId: autoChildRunId,
						status: autoDispatch.status,
						...(autoDispatch.error
							? { error: autoDispatch.error.slice(0, 200) }
							: {}),
					},
				}
			: {}),
		// Top-level mirror of the route's content-hash version (also nested in
		// `kernelRoute.routerVersion`) so the run row is queryable by version
		// without descending into the route object. Null on route-less turns.
		...(routerVersion ? { routerVersion } : {}),
		...(kernelResult
			? {
					contextManifest: {
						...kernelResult.contextManifest,
						inputTokens: routeUsage?.inputTokens ?? null,
					},
				}
			: {}),
		...(kernelHarnessVersion
			? {
					harnessVersionId: kernelHarnessVersion.id,
					harnessSubjectKind: kernelHarnessVersion.subjectKind,
					harnessSubjectId: kernelHarnessVersion.subjectId,
				}
			: {}),
		// Per-stage first-token latency snapshot (kernel/turn-stage-timings.ts):
		// turn-type + cold/warm-isolate tags, enqueue→work gap, and ms offsets
		// for each stage boundary the turn passed. Rides this existing terminal
		// metadata write — never a separate persist — and reaches the operator
		// via readRun → Tedix OS loadHomeRun like every other metadata key.
		kernelTurnTimings: {
			...stageTimings.snapshot({
				enqueuedAt: createdAt,
				settledAt,
				turnType,
			}),
			routeAttempts,
		},
		// Route-pass hedge record (route-planner.ts `KernelRouteHedge`): whether
		// a second identical request fired, which one won, and what the loser
		// consumed. Present on every streamed route pass, fired or not, so the
		// fire rate is readable from run metadata.
		...(kernelResult?.routeHedge
			? { kernelRouteHedge: kernelResult.routeHedge }
			: {}),
		bodyExecutionResult,
	};
	return { routeFailure, turnRunMetadata };
}
