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
import type { HomeDelegationAgentReview } from "./delegation-approver";
import type { KernelResult } from "./kernel-types";
import type { KernelTurnStageTimings } from "../../../kernel/turn-stage-timings";
import type { HomeDelegationEvidence } from "./route-response";

export function delegationApprovalExpiry(
	requestedAt: string,
	governancePolicy: KernelTurnWorkInput["governancePolicy"],
) {
	return new Date(
		Date.parse(requestedAt) +
			resolveApprovalTtlHours(governancePolicy) * 3_600_000,
	).toISOString();
}

// An agent-routable hold with a resolved approver becomes a held Work Item
// and a review proposal. If that cannot be arranged, keep the operator card.
export async function requestHeldDelegationReview(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	heldDelegation: HomeDelegationEvidence,
	route: KernelResult["route"] | undefined,
	objectiveId: string | undefined,
): Promise<HomeDelegationAgentReview | null> {
	if (
		heldDelegation.decision.approvalRoute !== "agent" ||
		!heldDelegation.approver
	) {
		return null;
	}
	const { approver, workOrder } = heldDelegation;
	const { runRowMetadata, runtimeMetadata } = input;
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
		return unavailable("agent review is not wired in this runtime");
	}
	if (boundWorkItemId) {
		return unavailable(
			`this run is already bound to Work Item ${boundWorkItemId}`,
		);
	}

	const requestedAt = deps.nowIso();
	try {
		return await deps.requestDelegationAgentReview({
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			homeRunId: input.runId,
			content: input.content,
			objectiveId,
			approverTediId: approver.tediId,
			approverTediLabel: approver.label,
			targetTediId: workOrder.targetTediId,
			targetTediLabel: workOrder.targetTediLabel ?? null,
			holdReason: heldDelegation.decision.reason,
			route: {
				risk: route?.risk ?? "unknown",
				targetActivityId: route?.targetActivityId ?? null,
				effortClass: route?.effortClass ?? null,
				rationale: route?.rationale ?? "",
			},
			workOrder: workOrder as unknown as Record<string, unknown>,
			executionRequirement: workOrder.executionRequirement,
			requestedAt,
			expiresAt: delegationApprovalExpiry(requestedAt, input.governancePolicy),
		});
	} catch (error) {
		console.warn({
			component: "kernel.turn_work",
			event: "delegation_agent_review_request_failed",
			error: safeExceptionTopology(error),
		});
		return unavailable(deps.errorMessage(error));
	}
}

function resolveDispatchFanOutCap(
	env: KernelTurnWorkDeps["env"],
	governancePolicy: KernelTurnWorkInput["governancePolicy"],
) {
	const raw = (env as unknown as { KERNEL_MAX_DELEGATIONS?: string })
		.KERNEL_MAX_DELEGATIONS;
	if (raw !== undefined && raw !== "") {
		const cap = Number.parseInt(raw, 10);
		if (Number.isFinite(cap) && cap >= 1) return cap;
	}
	return resolveKernelFanOutCap(governancePolicy);
}

// Skip the spawn if an operator canceled while the kernel was planning.
// If the read fails, dispatch proceeds and run-set reconciliation can stop the child.
async function isRunCanceledBeforeDispatch(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
) {
	try {
		const run = await getKernelRuntimeRun(deps.db, {
			id: input.runId,
			organizationId: input.organizationId,
		});
		return run?.status === "canceled";
	} catch {
		return false;
	}
}

function resolveSelectedWorkItemId(input: KernelTurnWorkInput) {
	const selectedWorkIds = [
		input.runRowMetadata.workItemId,
		input.runtimeMetadata.workItemId,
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
	return selectedWorkItemId;
}

export async function dispatchTurnDelegation(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: {
		kernelResult: KernelResult | null;
		observeOnly: boolean;
		stageTimings: KernelTurnStageTimings;
		objectiveId: string | undefined;
		currentDelegationDepth: number;
	},
) {
	const {
		organizationId,
		conversationId,
		runId,
		userMessageId,
		content,
		createdAt,
	} = input;
	const {
		kernelResult,
		observeOnly,
		stageTimings,
		objectiveId,
		currentDelegationDepth,
	} = options;
	const fanOutCap = resolveDispatchFanOutCap(deps.env, input.governancePolicy);
	let autoDispatch: AutoDelegationDispatchResult | null = null;
	let autoDelegationWorkItemId: string | null = null;
	const autoDelegation =
		!observeOnly &&
		kernelResult?.delegation &&
		shouldAutoDispatch(kernelResult.delegation)
			? kernelResult.delegation
			: null;
	// The spawn call counts toward the cap as well as the child.
	const fanOutCapBlocked = fanOutCap < 2;
	const canceledBeforeDispatch =
		deps.dispatchAutoDelegation && autoDelegation && !fanOutCapBlocked
			? await isRunCanceledBeforeDispatch(deps, input)
			: false;
	if (
		!canceledBeforeDispatch &&
		deps.dispatchAutoDelegation &&
		autoDelegation
	) {
		if (fanOutCapBlocked) {
			autoDispatch = {
				childRunId: "",
				status: "failed",
				error: `fan-out cap reached: maxDelegationsPerTurn=${fanOutCap} counts the dispatch spawn itself, leaving no room for a child delegation this turn — fan out in waves across turns (raise maxDelegationsPerTurn to widen each wave)`,
			};
		} else if (
			!deps.createDelegationWorkItem ||
			!deps.predictAutoDelegationChildRunId
		) {
			// The supervised child needs both the Home run ID and Work Item ID.
			autoDispatch = {
				childRunId: "",
				status: "failed",
				error:
					"supervised delegation requires Work Item minting and a deterministic child run id",
			};
		} else {
			emitProgress(
				deps,
				"Dispatching to ",
				autoDelegation.workOrder.targetTediLabel || undefined,
				undefined,
				"delegating",
			);
			stageTimings.mark("dispatchStarted");
			try {
				const selectedWorkItemId = resolveSelectedWorkItemId(input);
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
	// Track a queued router-decided child if minting returned no Work Item.
	// The child run ID deduplicates retries.
	autoDelegationWorkItemId ??=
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
