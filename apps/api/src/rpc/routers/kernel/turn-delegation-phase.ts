import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { UuidParamSchema } from "@tedix/api-contract/schemas/common";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	resolveApprovalTtlHours,
	resolveKernelFanOutCap,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import {
	type AutoDelegationDispatchResult,
	shouldAutoDispatch,
} from "./auto-dispatch";
import { type HomeDelegationAgentReview } from "./delegation-approver";
import type { KernelResult } from "./kernel-types";
import type { KernelTurnStageTimings } from "../../../kernel/turn-stage-timings";

export async function runTurnDelegationPhase(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: {
		kernelResult: KernelResult | null;
		observeOnly: boolean;
		stageTimings: KernelTurnStageTimings;
		objectiveId: string | undefined;
		currentDelegationDepth: number;
		writeProposalActive: boolean;
		writeWillAutoResolve: boolean;
	},
) {
	const {
		organizationId,
		conversationId,
		runId,
		userMessageId,
		content,
		createdAt,
		runRowMetadata,
		runtimeMetadata,
	} = input;
	const {
		kernelResult,
		observeOnly,
		stageTimings,
		objectiveId,
		currentDelegationDepth,
		writeProposalActive,
		writeWillAutoResolve,
	} = options;
	const delegationApprovalActive = Boolean(
		!observeOnly &&
		kernelResult?.route?.routeKind === "delegate_tedi" &&
		kernelResult.delegation?.decision.mode === "needs_approval",
	);
	// The target is at its delegated-run limit: the run waits `queued` with no
	// approval card, and KernelDO reconciliation dispatches it when a slot frees.
	const delegationDeferred = Boolean(
		!observeOnly &&
		kernelResult?.route?.routeKind === "delegate_tedi" &&
		kernelResult.delegation?.decision.mode === "deferred",
	);
	// Agent-in-the-loop review of a held delegation: an agent-routable hold
	// with a resolved approver becomes a held Work Item plus a Work approval
	// proposal for that tedi. Anything that prevents it keeps the operator card.
	const heldDelegation = delegationApprovalActive
		? (kernelResult?.delegation ?? null)
		: null;
	let delegationAgentReview: HomeDelegationAgentReview | null = null;
	if (
		heldDelegation?.decision.approvalRoute === "agent" &&
		heldDelegation.approver
	) {
		const approver = heldDelegation.approver;
		const unavailable = (reason: string): HomeDelegationAgentReview => ({
			status: "unavailable",
			approverTediId: approver.tediId,
			approverTediLabel: approver.label,
			reason: reason.slice(0, 300),
		});
		const boundWorkItemId =
			typeof runRowMetadata.workItemId === "string"
				? runRowMetadata.workItemId
				: typeof runtimeMetadata.workItemId === "string"
					? runtimeMetadata.workItemId
					: null;
		if (!deps.requestDelegationAgentReview) {
			delegationAgentReview = unavailable(
				"agent review is not wired in this runtime",
			);
		} else if (boundWorkItemId) {
			delegationAgentReview = unavailable(
				`this run is already bound to Work Item ${boundWorkItemId}`,
			);
		} else {
			const requestedAt = deps.nowIso();
			const route = kernelResult?.route;
			try {
				delegationAgentReview = await deps.requestDelegationAgentReview({
					organizationId,
					conversationId,
					homeRunId: runId,
					content,
					objectiveId,
					approverTediId: approver.tediId,
					approverTediLabel: approver.label,
					targetTediId: heldDelegation.workOrder.targetTediId,
					targetTediLabel: heldDelegation.workOrder.targetTediLabel ?? null,
					holdReason: heldDelegation.decision.reason,
					route: {
						risk: route?.risk ?? "unknown",
						targetActivityId: route?.targetActivityId ?? null,
						effortClass: route?.effortClass ?? null,
						rationale: route?.rationale ?? "",
					},
					workOrder: heldDelegation.workOrder as unknown as Record<
						string,
						unknown
					>,
					executionRequirement: heldDelegation.workOrder.executionRequirement,
					requestedAt,
					expiresAt: new Date(
						Date.parse(requestedAt) +
							resolveApprovalTtlHours(input.governancePolicy) * 3_600_000,
					).toISOString(),
				});
			} catch (error) {
				console.warn({
					component: "kernel.turn_work",
					event: "delegation_agent_review_request_failed",
					error: safeExceptionTopology(error),
				});
				delegationAgentReview = unavailable(deps.errorMessage(error));
			}
		}
	}
	const agentReviewPending = delegationAgentReview?.status === "pending";
	// The operator card's review window; reconciliation expires it afterwards.
	const delegationApprovalExpiresAt = heldDelegation
		? new Date(
				Date.parse(deps.nowIso()) +
					resolveApprovalTtlHours(input.governancePolicy) * 3_600_000,
			).toISOString()
		: null;
	if (writeProposalActive || delegationApprovalActive) {
		// The approval row exists — the run parks as requires_approval; either a
		// human resolves the card, or (when trusted) the auto-resolve sink settles
		// it in-turn right after parking.
		emitProgress(
			deps,
			writeWillAutoResolve
				? "Auto-approving trusted write"
				: agentReviewPending
					? `Awaiting ${delegationAgentReview?.approverTediLabel ?? "approver"} decision`
					: "Awaiting approval",
		);
	}

	// Autonomous delegation dispatch: when the verdict is `auto` and a dispatcher
	// is wired, spawn a supervised child run on the target tedi. Fail-soft — a
	// dispatch error is recorded on the run (homeAutoDispatch.status="failed")
	// and the parent turn is marked failed instead of pretending a handoff was
	// delivered. Dormant by data: tedis default requiresApproval:true, so the gate
	// returns needs_approval (not auto) until a tedi is explicitly opted in via
	// policy.
	//
	// Fan-out cap (a spawn_bounds-style pattern): the dispatch spawn call itself
	// counts as the first delegation, so a cap of N admits N-1 child dispatches
	// per turn. A single kernel auto-dispatch path always issues exactly 1 child,
	// so the cap fires only when maxDelegationsPerTurn < 2 (cap of 1 = the spawn
	// call alone fills it → kill-switch). Fail-closed past the cap: blocked
	// dispatch produces an explicit "fan-out cap reached" error, not a silent drop.
	//
	// KERNEL_MAX_DELEGATIONS: env-configurable override (default 32). Takes
	// precedence over the governance-policy cap when set. Fail-soft: bad value
	// falls through to resolveKernelFanOutCap(governancePolicy).
	const fanOutCap = (() => {
		const raw = (deps.env as unknown as { KERNEL_MAX_DELEGATIONS?: string })
			.KERNEL_MAX_DELEGATIONS;
		if (raw !== undefined && raw !== "") {
			const n = Number.parseInt(raw, 10);
			if (Number.isFinite(n) && n >= 1) return n;
		}
		return resolveKernelFanOutCap(input.governancePolicy);
	})();
	let autoDispatch: AutoDelegationDispatchResult | null = null;
	let autoDelegationWorkItemId: string | null = null;
	const autoDelegation =
		!observeOnly &&
		kernelResult?.delegation &&
		shouldAutoDispatch(kernelResult.delegation)
			? kernelResult.delegation
			: null;
	// Every auto-dispatched child is an MCP-supervised execution. Its credential
	// exchange and runtime binding require the durable `{homeRunId, workItemId}`
	// pair; dispatching a child without the Work Item creates an unauthorizable
	// run that fails before its first tool call. Explicit delegation intent still
	// controls routing, but cannot control this execution-identity prerequisite.
	const mintDelegationWorkItem = Boolean(autoDelegation);
	// Spawn-bound counting (spawn_bounds-style semantics): the dispatch spawn
	// call itself is the first counted delegation, so `fanOutCap < 2` means the
	// spawn call alone fills the cap — no room for this turn's single child.
	const fanOutCapBlocked = fanOutCap < 2;
	// ── Pre-dispatch cancel gate (P0) ──────────────────────────────────────────
	// An operator cancel that lands while the kernel is planning must prevent
	// the child dispatch entirely. Re-read the run row immediately before a
	// dispatch would fire: cancelKernelRunCore durably moves the row to
	// `canceled` while this turn is in flight, so a canceled row here means the
	// operator already aborted — skip the spawn and settle the turn with the
	// canceled marker below. Fail-open on a read error: the dispatch proceeds
	// exactly as today and the post-cancel run-set reconcile (run-store) stops
	// the child on the next read.
	let canceledBeforeDispatch = false;
	if (deps.dispatchAutoDelegation && autoDelegation && !fanOutCapBlocked) {
		try {
			const gateRow = await getKernelRuntimeRun(deps.db, {
				id: runId,
				organizationId,
			});
			canceledBeforeDispatch = gateRow?.status === "canceled";
		} catch {
			canceledBeforeDispatch = false;
		}
	}
	// When canceledBeforeDispatch is true neither branch fires: no dispatch and
	// no fan-out-cap failure record — the turn is already canceled and the
	// canceled settle below owns the terminal transcript state.
	if (
		!canceledBeforeDispatch &&
		deps.dispatchAutoDelegation &&
		autoDelegation &&
		fanOutCapBlocked
	) {
		// Fail-closed: record an explicit cap-exceeded failure so the run row
		// surfaces the block reason rather than silently completing without dispatch.
		autoDispatch = {
			childRunId: "",
			status: "failed",
			error: `fan-out cap reached: maxDelegationsPerTurn=${fanOutCap} counts the dispatch spawn itself, leaving no room for a child delegation this turn — fan out in waves across turns (raise maxDelegationsPerTurn to widen each wave)`,
		};
	} else if (
		!canceledBeforeDispatch &&
		deps.dispatchAutoDelegation &&
		autoDelegation &&
		(!deps.createDelegationWorkItem || !deps.predictAutoDelegationChildRunId)
	) {
		// Fail closed rather than creating the known-invalid `homeRunId`-only
		// child context. Production wiring supplies both dependencies; this guards
		// future runtimes and test hosts that accidentally omit the authority mint.
		autoDispatch = {
			childRunId: "",
			status: "failed",
			error:
				"supervised delegation requires Work Item minting and a deterministic child run id",
		};
	} else if (
		!canceledBeforeDispatch &&
		deps.dispatchAutoDelegation &&
		autoDelegation
	) {
		emitProgress(
			deps,
			`Dispatching to `,
			autoDelegation.workOrder.targetTediLabel || undefined,
			undefined,
			"delegating",
		);
		stageTimings.mark("dispatchStarted");
		try {
			if (
				mintDelegationWorkItem &&
				deps.createDelegationWorkItem &&
				deps.predictAutoDelegationChildRunId
			) {
				const selectedWorkIds = [
					runRowMetadata.workItemId,
					runtimeMetadata.workItemId,
				]
					.filter((value) => value !== undefined)
					.map((value) => {
						const parsed = UuidParamSchema.safeParse({
							id: typeof value === "string" ? value.trim() : value,
						});
						if (!parsed.success)
							throw baseErrorConstructors.BAD_REQUEST({
								message: "Selected Work Item must be a valid Work ID",
							});
						return parsed.data.id;
					});
				const selectedWorkItemId = selectedWorkIds[0];
				if (selectedWorkIds.some((id) => id !== selectedWorkItemId))
					throw baseErrorConstructors.CONFLICT({
						message: "Home run contains conflicting selected Work Items",
					});
				const predictedChildRunId = deps.predictAutoDelegationChildRunId({
					homeRunId: runId,
					delegatedTediId: autoDelegation.workOrder.targetTediId,
				});
				const admittedWorkItemId = await deps.createDelegationWorkItem({
					autonomyClass: autoDelegation.workOrder.autonomyClass,
					assigneeTediId: autoDelegation.workOrder.targetTediId,
					childRunId: predictedChildRunId,
					content,
					conversationId,
					createdAt,
					executionRequirement: autoDelegation.workOrder.executionRequirement,
					homeRunId: runId,
					organizationId,
					objectiveId,
					...(selectedWorkItemId ? { workItemId: selectedWorkItemId } : {}),
				});
				if (selectedWorkItemId && admittedWorkItemId !== selectedWorkItemId)
					throw baseErrorConstructors.FORBIDDEN({
						message: "Selected Work Item was not admitted for this delegation",
					});
				autoDelegationWorkItemId = admittedWorkItemId;
			}
			autoDispatch = await deps.dispatchAutoDelegation({
				attachments: input.attachments,
				homeRunId: runId,
				homeConversationId: conversationId,
				userMessageId,
				content,
				delegatedTediId: autoDelegation.workOrder.targetTediId,
				organizationId,
				workOrder: autoDelegation.workOrder,
				...(autoDelegationWorkItemId
					? { workItemId: autoDelegationWorkItemId }
					: {}),
				// Depth propagation: thread this run's chain depth so the child
				// runner stamps the auto-delegated child at parent+1. Without this the
				// child was always stamped 1 and MAX_DELEGATION_DEPTH never bounded the
				// self-propagating auto-delegation runaway.
				delegationDepth: currentDelegationDepth,
			});
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "auto_dispatch_failed",
				error: safeExceptionTopology(error),
			});
			autoDispatch = {
				childRunId: "",
				status: "failed",
				error: deps.errorMessage(error),
			};
		}
		stageTimings.mark("dispatchEnded");
	}
	const autoDelegatedTediId =
		autoDispatch && autoDelegation
			? autoDelegation.workOrder.targetTediId
			: null;
	const autoChildRunId = autoDispatch?.childRunId
		? autoDispatch.childRunId
		: null;
	const autoDispatchSucceeded =
		autoDispatch?.status === "queued" &&
		Boolean(autoDelegatedTediId && autoChildRunId);
	const autoDispatchFailed = autoDispatch?.status === "failed";
	// Work-Item auto-tracking for a router-decided single delegation. The eager
	// create on the explicit `delegateToTediId` path (kernel-runtime.ts) never
	// fires here — a `delegate_tedi` route runs in this turn body, not on that
	// path — so a router-decided delegation was untracked. Mirror it: effective
	// assignee = the resolved-route tedi (`autoDelegatedTediId`). Idempotent
	// (sourceIntentId=childRunId dedupes a re-fired turn) + fail-soft (helper
	// returns null). The plan path is excluded by construction — homePlan turns
	// are not kernelEligible and never reach this body (approvePlanAssignments
	// owns plan Work Items), so there is no double-create.
	autoDelegationWorkItemId ??=
		mintDelegationWorkItem &&
		deps.createDelegationWorkItem &&
		autoDelegation &&
		autoDispatchSucceeded &&
		autoDelegatedTediId &&
		autoChildRunId
			? await deps.createDelegationWorkItem({
					assigneeTediId: autoDelegatedTediId,
					childRunId: autoChildRunId,
					content,
					conversationId,
					createdAt,
					executionRequirement: autoDelegation.workOrder.executionRequirement,
					homeRunId: runId,
					organizationId,
					objectiveId,
				})
			: null;

	return {
		delegationApprovalActive,
		delegationDeferred,
		heldDelegation,
		delegationAgentReview,
		agentReviewPending,
		delegationApprovalExpiresAt,
		autoDelegation,
		autoDelegationWorkItemId,
		autoDispatch,
		autoDispatchSucceeded,
		autoDispatchFailed,
		autoDelegatedTediId,
		autoChildRunId,
		canceledBeforeDispatch,
	};
}
