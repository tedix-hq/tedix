/**
 * kernel turn work — the detached-execution body of
 * `kernelRuntime.enqueueMessage`'s kernel path (route decision, optional write
 * proposal, completion patch, transcript events).
 *
 * Why this is a separate module, and the dated findings behind the ordering
 * below: `docs/engineering/cognition/kernel-execution-model.md`.
 *
 * Contracts:
 *  - Runs in two execution contexts: inline in the HTTP request (awaited +
 *    `context.waitUntil`) and inside `KernelDO.processTurn`, where a
 *    disconnected caller cannot cancel the turn.
 *  - Persist-first: the `message.received` / `run.started` / run-row inserts
 *    happen before this function is called. The run row is patched
 *    running → terminal/requires_approval here with a conditional update, so
 *    operator cancels and double execution cannot clobber a terminal state.
 *  - Dependencies (the `./run-store` insert helpers, render helpers, the
 *    `activeKernel`/`activeKernelWriteProposalPlanner` test seams) are injected
 *    via {@link KernelTurnWorkDeps}; see `buildKernelTurnWorkDeps`.
 *  - This module must not import `kernel-runtime.ts` — the router imports this
 *    module, so a value import back would create a cycle.
 */

import { StewardCloseoutTargetsSchema } from "@tedix/api-contract/schemas/work-items";
import {
	billingPolicyDenialDetail,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { runWorkflowConfirmIntercept } from "./turn-work-intercepts";
import type { KernelRouteAttempt } from "./route-planner";
import { isHomeAnswerIncompleteError } from "./route-streams";
import { runInboxWakeIntercept } from "./turn-work-inbox";
import {
	emitProgress,
	emitProgressEvent,
	type KernelTurnWorkDeps,
	type KernelTurnWorkInput,
} from "./turn-work-context";
import { type KernelExecutionAttempt } from "./gateway-attribution";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	decideKernelWriteApproval,
	type KernelWriteApprovalDecision,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { readLatestRunAwaitingDelegationApproval } from "@tedix/db/queries/kernel-run-lookups";
import { createKernelTurnStageTimings } from "../../../kernel/turn-stage-timings";
import {
	type BillingPolicyDenialCode,
	billingPolicyDenialCode,
} from "./billing-reservation";
import { renderHeldDelegationLine } from "./delegation-approver";
import type { runKernel } from "./index";
import {
	type KernelWriteProposalDeclined,
	renderWriteDeclined,
} from "./write-proposal";
import { correctWriteRoute } from "./write-tool-intent";
import { organizationGatewayApp } from "./organization-gateway-app";
import { runTurnDelegationPhase } from "./turn-delegation-phase";
import {
	prepareTurnTerminalEvidence,
	settleKernelTurn,
} from "./turn-terminal-metadata";
import { planAndParkKernelWriteProposal } from "./write-proposal-parking";

/** Explicit or run-stamped parent tedi of a nested delegation. */
function readParentTediId(...sources: Array<unknown>): string | null {
	for (const source of sources) {
		if (source && typeof source === "object") {
			const value = (source as { parentTediId?: unknown }).parentTediId;
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	}
	return null;
}

/**
 * The model started answering and stopped before it finished. Never leave the
 * streamed preamble as the final message: say so plainly, with a retry.
 */
export const HOME_ANSWER_STOPPED_RETRY_SCHEDULED_MESSAGE =
	"I stopped before finishing. Your message is saved; I’ll try again automatically in 20 seconds.";
export const HOME_ANSWER_STOPPED_MESSAGE =
	"I stopped before finishing. Try again?";

/** Shown only after the saved turn has spent its automatic retry. */
const KERNEL_MODEL_UNAVAILABLE_MESSAGE =
	"I couldn't finish routing this turn because the configured model did not produce a valid route decision. Your message is saved. I retried it automatically once, but the models are still unavailable.";

/**
 * Operator-facing notice when the kernel turn was denied by the workspace's
 * runtime-entitlement/billing admission — a deterministic policy denial, not a
 * provider failure. Kept distinct from {@link KERNEL_MODEL_UNAVAILABLE_MESSAGE}
 * so a suspended billing account never impersonates an infra outage. The turn
 * still settles `failed`.
 */
function renderKernelBillingBlockedMessage(
	code: BillingPolicyDenialCode,
	detail: string,
): string {
	return `I couldn't run this turn. ${[runtimeInferenceDenialMessage(code), detail].filter(Boolean).join(" ")} An organization owner can review Billing at /admin/billing. For runtime entitlement settings, review the Team page's Runtime entitlement card.`;
}

export type KernelTurnWorkResult = Awaited<
	ReturnType<typeof runKernelTurnWork>
>;

/**
 * Read side: extract this run's delegation-chain depth from its metadata
 * (stamped by `kernelDelegateRunner` as parent+1). Reads `runRowMetadata` first,
 * then `runtimeMetadata`; a non-numeric/absent value ⇒ 0 (a top-level Home turn).
 */
export function readDelegationDepth(...sources: Array<unknown>): number {
	for (const source of sources) {
		if (source && typeof source === "object") {
			const value = (source as { delegationDepth?: unknown }).delegationDepth;
			if (typeof value === "number" && Number.isFinite(value)) return value;
		}
	}
	return 0;
}

/**
 * Run one kernel-eligible Home turn end to end. Behavior-preserving extraction
 * of the `turnWork` IIFE from `kernelRuntime.enqueueMessage` — see module doc.
 */
export async function runKernelTurnWork(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
) {
	const {
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		content,
		modelRef,
		createdAt,
		runRowMetadata,
		runtimeMetadata,
	} = input;

	// Per-stage first-token latency instrumentation (advisory — see
	// kernel/turn-stage-timings.ts). Created at entry so `enqueueToWorkMs`
	// (persist-first insert → turn-body start: edge/DO dispatch + isolate wait)
	// is measured from the true body start. Intercepted turns (inbox wake,
	// workflow confirm) return early and never snapshot — only the main kernel
	// body attaches `metadata.kernelTurnTimings`, on its existing terminal
	// metadata write.
	const stageTimings = deps.stageTimings ?? createKernelTurnStageTimings();

	const persistedExecutionPolicy =
		input.runtimeMetadata.executionPolicy === "observe_only" ||
		input.runRowMetadata.executionPolicy === "observe_only"
			? "observe_only"
			: input.runtimeMetadata.executionPolicy === "normal" ||
				  input.runRowMetadata.executionPolicy === "normal"
				? "normal"
				: undefined;
	const executionPolicy =
		input.executionPolicy ?? persistedExecutionPolicy ?? "normal";
	const observeOnly = executionPolicy === "observe_only";
	{
		const { claimKernelExecutionPolicy } =
			await import("../../../kernel/runtime-submission-bridge");
		await claimKernelExecutionPolicy(deps.db, {
			runId,
			organizationId,
			conversationId,
			idempotencyKey: runId,
			delegatedTediId: null,
			executionPolicy,
		});
	}
	const wakeResult = observeOnly
		? null
		: await runInboxWakeIntercept(deps, input);
	if (wakeResult) return wakeResult;

	const workflowConfirmResult = observeOnly
		? null
		: await runWorkflowConfirmIntercept(deps, input);
	if (workflowConfirmResult) return workflowConfirmResult;

	// Delegation depth: read this run's chain depth once (stamped on the run
	// metadata by kernelDelegateRunner as parent+1). Reused by both the planner's
	// own delegate-decision gate and the auto-dispatch metadata below, so an
	// auto-delegated child inherits parent+1 instead of being re-stamped to 1.
	const currentDelegationDepth = readDelegationDepth(
		runRowMetadata,
		runtimeMetadata,
	);
	const objectiveId =
		typeof runtimeMetadata.objectiveId === "string" &&
		runtimeMetadata.objectiveId.length > 0
			? runtimeMetadata.objectiveId
			: undefined;
	const planRequest =
		!observeOnly && currentDelegationDepth === 0 && !deps.requesterTediId
			? { createdAt, objectiveId }
			: undefined;
	// Context assembly runs first inside `deps.kernel`; its end is marked by the
	// planner's "thinking" milestone, which moves the phase on to planning.
	emitProgress(
		deps,
		"Planning route",
		undefined,
		undefined,
		"preparing_context",
	);
	stageTimings.mark("routePlanStarted");
	// Billing-policy denial thread: the planner rethrows the canonical
	// `Inference blocked by billing policy: <code>` admission denial instead of
	// folding it into the provider-outage null (route-planner.ts). Classify it
	// here so the settle below renders the honest billing notice; every other
	// throw stays the fail-soft null → model-unavailable path.
	const executionAttempts: KernelExecutionAttempt[] = [];
	const routeAttempts: KernelRouteAttempt[] = [];
	let billingDenialCode: BillingPolicyDenialCode | null = null;
	let residencyDenialMessage: string | null = null;
	let billingDenialDetail = "";
	// The answer began but did not finish (output or step limit).
	let answerIncomplete = false;
	let kernelResult = await deps
		.kernel({
			...(runtimeMetadata.stewardCloseoutTargets !== undefined
				? {
						stewardCloseoutTargets: StewardCloseoutTargetsSchema.parse(
							runtimeMetadata.stewardCloseoutTargets,
						),
					}
				: {}),
			holdDecisionWork: deps.holdAfterSettle,
			onExecutionAttempts: (attempts) => executionAttempts.push(...attempts),
			onRouteAttempts: (attempts) => routeAttempts.push(...attempts),
			attachments: input.attachments,
			...(deps.relevanceCandidates
				? { relevanceCandidates: deps.relevanceCandidates }
				: {}),
			...(deps.previousRelevanceRecall
				? {
						previousRelevanceRecall: deps.previousRelevanceRecall,
					}
				: {}),
			...(deps.previousHistoryCheckpoint
				? {
						previousHistoryCheckpoint: deps.previousHistoryCheckpoint,
					}
				: {}),
			...(deps.onHistoryCheckpoint
				? { onHistoryCheckpoint: deps.onHistoryCheckpoint }
				: {}),
			...(deps.previousInventorySnapshot
				? {
						previousInventorySnapshot: deps.previousInventorySnapshot,
					}
				: {}),
			...(deps.onInventorySnapshot
				? { onInventorySnapshot: deps.onInventorySnapshot }
				: {}),
			...(typeof input.runRowMetadata.promptTokenBudget === "number"
				? {
						promptTokenBudget: input.runRowMetadata.promptTokenBudget,
					}
				: {}),
			...(typeof input.runRowMetadata.rankingBudgetMs === "number"
				? {
						rankingBudgetMs: input.runRowMetadata.rankingBudgetMs,
					}
				: {}),
			...(deps.contextCache ? { contextCache: deps.contextCache } : {}),
			db: deps.db,
			env: deps.env as unknown as Parameters<typeof runKernel>[0]["env"],
			organizationId,
			// Advisory mid-turn progress is re-wrapped through emitProgress so
			// planner emissions inherit the same fail-soft guarantee as milestones.
			// Stage marks piggyback on the same seam: the first planner emission
			// (in practice the post-context-assembly "thinking" milestone) splits
			// context assembly from the LLM call, and the first answerDelta is the
			// turn's first streamed token. mark() is first-occurrence-only.
			onProgress: (progress) => {
				stageTimings.mark("plannerFirstProgress");
				if (progress.answerDelta) stageTimings.mark("firstAnswerDelta");
				emitProgressEvent(
					deps,
					observeOnly && progress.answerDelta
						? { ...progress, answerDelta: undefined }
						: progress,
				);
			},
			// Acting user used for org context and authority assembly.
			descopeUserId: input.descopeUserId,
			externalAgentPrincipalId: input.externalAgentPrincipalId,
			canReadWorkItems: input.canReadWorkItems,
			content,
			modelRef,
			modelRefIsDefault: input.modelRefIsDefault,
			runId,
			planRequest,
			workItemId:
				typeof runtimeMetadata.workItemId === "string"
					? runtimeMetadata.workItemId
					: undefined,
			inferenceSource:
				typeof runtimeMetadata.source === "string"
					? `kernel:${runtimeMetadata.source}`
					: "kernel:route",
			// Kernel conversational memory: the conversation id scopes the
			// bounded history read; the user message id excludes this turn's
			// already-persisted `message.received` row (persist-first ordering
			// above) so it is not duplicated alongside `content`.
			conversationId,
			currentUserMessageId: userMessageId,
			// Per-turn operator abort (docs/engineering/cognition/kernel-execution-model.md
			// "Operator cancel"): absent on the inline turn-work path. When
			// present (KernelDO), combined by planKernelRoute with its own
			// internal timeout/idle signals so a cancel actually stops the
			// in-flight LLM call.
			abortSignal: deps.plannerAbortSignal,
			readSteering: deps.readSteering,
			// Read side: surface this run's chain depth (stamped on the run
			// metadata by kernelDelegateRunner as parent+1) so the kernel's own
			// delegate decision enforces MAX_DELEGATION_DEPTH end-to-end. Read from
			// runRowMetadata first, then runtimeMetadata; absent ⇒ 0 (top-level).
			delegationDepth: currentDelegationDepth,
			parentTediId: readParentTediId(runRowMetadata, runtimeMetadata),
			requesterTediId: deps.requesterTediId ?? null,
		})
		.catch((e) => {
			answerIncomplete = isHomeAnswerIncompleteError(e);
			billingDenialCode = billingPolicyDenialCode(e);
			billingDenialDetail = billingPolicyDenialDetail(
				e instanceof Error ? e.message : String(e),
			);
			if (
				billingDenialCode?.startsWith("eu_") ||
				billingDenialCode === "residency_policy_unavailable"
			) {
				const message = e instanceof Error ? e.message : String(e);
				residencyDenialMessage =
					message
						.split(" — ")
						.slice(1)
						.join(" — ")
						.replace(
							/^(?:EU_PROVIDER_[A-Z_]+|RESIDENCY_POLICY_UNAVAILABLE): /,
							"",
						) ||
					"An administrator must configure a verified EU model provider and its credential for this organization.";
			}
			if (billingDenialCode) {
				console.warn({
					component: "kernel.turn_work",
					event: "billing_policy_denied",
					code: billingDenialCode,
				});
			} else {
				console.warn({
					component: "kernel.turn_work",
					event: "kernel_planner_failed",
					organizationId,
					runId,
					error: safeExceptionTopology(e),
				});
			}
			return null;
		});
	const homePlan = planRequest ? (kernelResult?.homePlan ?? null) : null;
	// A follow-up must not bypass or multiply an unresolved decision. Keep the
	// original payload immutable; changing it requires rejecting that card first.
	const pendingDelegation =
		!observeOnly &&
		kernelResult?.delegation &&
		kernelResult.route.routeKind === "delegate_tedi"
			? await readLatestRunAwaitingDelegationApproval(deps.db, {
					organizationId,
					conversationId,
					excludeRunId: runId,
					targetTediId: kernelResult.delegation.workOrder.targetTediId,
				})
			: null;
	const pendingDelegationRunId = pendingDelegation?.id ?? null;
	if (pendingDelegationRunId && kernelResult) {
		const label =
			kernelResult.delegation?.workOrder.targetTediLabel ?? "this worker";
		kernelResult = {
			...kernelResult,
			route: { ...kernelResult.route, routeKind: "answer_in_home" },
			delegation: null,
			assistantContent: `A delegation to ${label} is already waiting for a decision on the existing card. No additional request was dispatched. To change the request, reject that card first, then describe the updated task.`,
		};
	}
	// Whatever capability the router guessed, a rename request keeps the
	// capability of the kind it names on the persisted route.
	if (kernelResult?.route) {
		const correctedRoute = correctWriteRoute(kernelResult.route, content);
		if (correctedRoute !== kernelResult.route)
			kernelResult = { ...kernelResult, route: correctedRoute };
	}
	// The router sees summarized app capabilities: live it routed "archive this
	// sheet" as a write with no app ("no listed app exposes an archive
	// capability"). Tedix's own Workspace tools sit on the organization's
	// gateway, so a write with no named app is planned there; the planner
	// still discovers the exact tool and the approval still applies.
	if (
		kernelResult?.route.routeKind === "propose_tool_write" &&
		!kernelResult.route.toolIntent?.appSlug?.trim()
	) {
		const gateway = await organizationGatewayApp(deps.db, organizationId).catch(
			() => null,
		);
		if (gateway)
			kernelResult = {
				...kernelResult,
				route: {
					...kernelResult.route,
					toolIntent: {
						capability: kernelResult.route.toolIntent?.capability ?? null,
						connectionStatus:
							kernelResult.route.toolIntent?.connectionStatus ?? "unknown",
						appSlug: gateway,
					},
				},
			};
	}
	stageTimings.mark("routePlanEnded");
	const evidence = prepareTurnTerminalEvidence(deps, input, kernelResult);
	stageTimings.mark("writeProposalPlanStarted");
	const {
		writeProposal,
		writeProposalDeclined,
		writeApprovalRequestId,
		ruleResolution,
		preparedAutoWrite,
	} = observeOnly
		? {
				writeProposal: null,
				writeProposalDeclined: null,
				writeApprovalRequestId: null,
			}
		: await planAndParkKernelWriteProposal(
				deps,
				input,
				kernelResult,
				executionAttempts,
				(stage) => stageTimings.mark(stage),
			);
	stageTimings.mark("writeProposalPlanEnded");
	const writeProposalActive = Boolean(writeProposal && writeApprovalRequestId);
	// The same policy decision gates direct execution and the parked approval path.
	const writeApprovalDecision: KernelWriteApprovalDecision | null =
		ruleResolution
			? { autoResolve: true, source: "policy", reason: ruleResolution }
			: writeProposal && writeApprovalRequestId
				? decideKernelWriteApproval({
						policy: input.governancePolicy,
						sessionAllowlist: input.sessionWriteAllowlist,
						proposal: {
							appSlug: writeProposal.appSlug,
							toolName: writeProposal.toolName,
							riskTier: writeProposal.riskTier,
						},
					})
				: null;
	const writeWillAutoResolve = Boolean(
		writeProposalActive &&
		writeApprovalDecision?.autoResolve &&
		(deps.autoResolveKernelWrite || deps.executeDirectWrite),
	);
	const delegation = await runTurnDelegationPhase(deps, input, {
		kernelResult,
		observeOnly,
		stageTimings,
		objectiveId,
		currentDelegationDepth,
		writeProposalActive,
		writeWillAutoResolve,
	});
	const { heldDelegation, agentReviewPending, autoDispatchFailed } = delegation;
	const declinedRecord =
		writeProposalDeclined as KernelWriteProposalDeclined | null;

	// When a propose_tool_write route was declined internally (declinedRecord set,
	// writeProposalActive false), the planner's optimistic "Confirm and I'll
	// prepare it for approval" text must not reach the operator — the write moat
	// held and nothing was created. Render an honest per-stage line instead.
	// When an active human approval exists, use the card. A trusted write that
	// will resolve through policy/session authorization must not falsely tell the
	// operator that a human click is still required; its terminal execution
	// receipt follows through the same audited approval latch. Otherwise, fall
	// back to the honest declined line or the kernel answer.
	// No route means no action was selected. Retry the saved turn once;
	// billing denials remain terminal and keep their policy explanation.
	const modelUnavailable = !kernelResult;
	const routeRetryCount =
		typeof runRowMetadata.routeRetryCount === "number"
			? runRowMetadata.routeRetryCount
			: 0;
	const routeRetryScheduled =
		modelUnavailable &&
		!billingDenialCode &&
		!observeOnly &&
		!deps.plannerAbortSignal?.aborted &&
		routeRetryCount === 0 &&
		Boolean(deps.scheduleRouteRedrive);
	const routeRetryAt = routeRetryScheduled
		? new Date(Date.parse(deps.nowIso()) + 20_000).toISOString()
		: null;
	const routedAssistantContent = autoDispatchFailed
		? "The delegated request failed during dispatch. No completed result was received. Open the run details for the error, and check any changes before retrying."
		: kernelResult?.assistantContent;
	const assistantContent = observeOnly
		? `Observation only: Kernel selected ${kernelResult?.route?.routeKind ?? "no route"}. No tools, workflows, approvals, writes, Work Items, or delegations were executed.`
		: modelUnavailable
			? billingDenialCode
				? (residencyDenialMessage ??
					renderKernelBillingBlockedMessage(
						billingDenialCode,
						billingDenialDetail,
					))
				: answerIncomplete
					? routeRetryScheduled
						? HOME_ANSWER_STOPPED_RETRY_SCHEDULED_MESSAGE
						: HOME_ANSWER_STOPPED_MESSAGE
					: routeRetryScheduled
						? "The configured model did not produce a valid route decision. Your message is saved; I’ll retry it automatically in 20 seconds."
						: routeRetryCount > 0
							? KERNEL_MODEL_UNAVAILABLE_MESSAGE
							: "The configured model did not produce a valid route decision. Your message is saved, but automatic retry is unavailable for this run."
			: writeProposalActive && writeProposal && writeApprovalRequestId
				? writeWillAutoResolve
					? `${writeApprovalDecision?.source === "session" ? "Authorized for this conversation" : "Authorized by tenant policy"}: executing \`${writeProposal.toolName}\` on ${writeProposal.appSlug}.`
					: deps.kernelWriteCardContent({
							approvalRequestId: writeApprovalRequestId,
							proposal: writeProposal,
						})
				: declinedRecord && kernelResult?.route
					? renderWriteDeclined(declinedRecord, kernelResult.route)
					: heldDelegation?.approver && !agentReviewPending
						? // The approver could not be engaged: the operator decides.
							renderHeldDelegationLine(
								heldDelegation.workOrder.targetTediLabel?.trim() ||
									"the selected tedi",
								null,
								heldDelegation.workOrder.objective,
							)
						: (routedAssistantContent ?? KERNEL_MODEL_UNAVAILABLE_MESSAGE);
	return settleKernelTurn(deps, input, {
		stageTimings,
		kernelResult,
		homePlan,
		observeOnly,
		executionAttempts,
		routeAttempts,
		billingDenialCode,
		residencyDenialMessage,
		answerIncomplete,
		pendingDelegationRunId,
		evidence,
		delegation,
		write: {
			writeProposal,
			writeApprovalRequestId,
			preparedAutoWrite,
			writeProposalActive,
			writeApprovalDecision,
			writeWillAutoResolve,
			declinedRecord,
		},
		modelUnavailable,
		routeRetryScheduled,
		routeRetryAt,
		assistantContent,
	});
}
