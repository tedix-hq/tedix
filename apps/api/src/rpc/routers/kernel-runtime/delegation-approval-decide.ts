import { delegationApprovalScopeDigest } from "./delegation-approval-scope";
import { staleDelegationResolutionTakeover } from "./delegation-resolution-recovery";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { findForeignActiveAttempt } from "../kernel/delegation-work-item";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { compareAndTouchKernelRuntimeRun } from "@tedix/db/queries/kernel-delegation-resolution-claims";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { nonNullRecord, nowIso, offsetIso } from "../kernel/runtime-shared";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { toJsonRecord } from "@tedix/db/utils/json";
import { approvedExecutionWorkOrder } from "./delegation-work-order";
import type {
	DelegationApprovalInput,
	loadAndAuthorizeDelegationApproval,
} from "./delegation-approval-load";
import { optionalString } from "@tedix/worker-kit/text";

export async function decideDelegationApproval(
	context: BaseContext,
	input: DelegationApprovalInput,
	{
		normalMarker,
		pending,
		delegationResolutionClaimId,
	}: Awaited<ReturnType<typeof loadAndAuthorizeDelegationApproval>>,
) {
	// A resolver cut off mid-decision leaves its claim behind. Once it is stale,
	// the next decision takes it over, or finishes the decision it recorded.
	const staleClaim =
		!input.recordedApproval && normalMarker?.phase === "resolving"
			? await staleDelegationResolutionTakeover(context, {
					run: input.run,
					decision: input.decision,
				})
			: undefined;
	const finishing = staleClaim?.recorded;
	let resolvedAt = nowIso();
	if (resolvedAt === input.run.updatedAt) resolvedAt = offsetIso(resolvedAt, 1);
	const baseWorkOrder = {
		...pending.workOrder,
		status: input.decision === "approve" ? "approved" : "rejected",
	};
	const nextWorkOrder =
		input.recordedApproval?.workOrder ??
		finishing?.workOrder ??
		(input.decision === "approve"
			? approvedExecutionWorkOrder({
					delegation: pending.delegation,
					note: input.note,
					workOrder: baseWorkOrder,
				})
			: baseWorkOrder);
	const nextDelegation = {
		...pending.delegation,
		resolution: input.recordedApproval
			? input.recordedApproval.resolution
			: finishing
				? finishing.resolution
				: (input.note ?? null),
		resolutionStatus: input.decision === "approve" ? "approved" : "rejected",
		resolvedAt:
			input.recordedApproval?.resolvedAt ??
			finishing?.approvalResolvedAt ??
			resolvedAt,
		...(input.recordedApproval
			? { resolvedBy: input.recordedApproval.resolvedBy }
			: finishing
				? { resolvedBy: finishing.resolvedBy }
				: input.resolvedBy
					? { resolvedBy: input.resolvedBy }
					: {}),
		workOrder: nextWorkOrder,
	};
	// Another executor already working the Work Item would make this a second
	// writer that admission refuses; the approval is still the operator's
	// decision, so record it and close the run instead of losing it.
	const heldWorkItemId =
		input.decision === "approve"
			? (input.approvedWorkItemId ??
				optionalString(nonNullRecord(pending.metadata)?.workItemId) ??
				optionalString(nonNullRecord(input.run.runtimeMetadata)?.workItemId))
			: undefined;
	const eventId =
		finishing?.approvalEventId ??
		[
			"home",
			input.organizationId,
			"event",
			"delegation.approval.resolved",
			input.run.conversationId,
			input.run.id,
			resolvedAt,
		].join(":");
	const decisionScopeDigest = await delegationApprovalScopeDigest({
		organizationId: input.organizationId,
		runId: input.run.id,
		conversationId: input.run.conversationId,
		targetTediId: pending.targetTediId,
		workItemId: heldWorkItemId ?? null,
		workOrder: nextWorkOrder,
	});
	// Atomic latch: the resolutionStatus check above is a read. Advance the
	// run's updatedAt with a compare-and-set against the row this resolver read,
	// so a concurrent operator and agent (or two operators) cannot both resolve.
	if (
		!input.recordedApproval &&
		!(await compareAndTouchKernelRuntimeRun(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
			status: input.run.status,
			expectedUpdatedAt: input.run.updatedAt,
			updatedAt: resolvedAt,
			requireNoDelegationResumeClaim: true,
			delegationResolutionClaimId,
			delegationApprovalEventId: eventId,
			delegationWorkItemId: heldWorkItemId,
			delegationScopeDigest: decisionScopeDigest,
			...(staleClaim
				? {
						staleDelegationResolutionClaim: staleClaim,
						...(finishing
							? { delegationApprovalResolvedAt: finishing.approvalResolvedAt }
							: {}),
					}
				: {}),
		}))
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${input.run.id} delegation approval changed while it was being resolved; reload and retry.`,
		);
	}
	const heldBy = heldWorkItemId
		? await findForeignActiveAttempt(context, {
				assigneeTediId: pending.targetTediId,
				homeRunId: input.run.id,
				now: resolvedAt,
				organizationId: input.organizationId,
				workItemId: heldWorkItemId,
			})
		: null;
	// Record a new approval only after admission, before dispatch. A recovered
	// decision already has its receipt.
	const recordDecision = async (alreadyInProgress = false) => {
		if (input.recordedApproval || finishing) return;
		await insertKernelRuntimeEvent(context, {
			id: eventId,
			organizationId: input.organizationId,
			kind: "approval.resolved",
			conversationId: input.run.conversationId,
			runId: input.run.id,
			delegatedTediId: pending.targetTediId,
			payload: {
				delegationWorkOrder: nextWorkOrder,
				resolvedBy: input.resolvedBy ?? null,
				resolution: input.note ?? null,
				status: nextDelegation.resolutionStatus,
			},
			runtimeMetadata: {
				source: "kernelRuntime.respondApproval",
				dispatch: alreadyInProgress
					? "home-delegation-already-in-progress"
					: input.decision === "approve"
						? "home-delegation-approved"
						: "home-delegation-rejected",
			},
			createdAt: resolvedAt,
		});
	};
	if (input.decision === "reject") await recordDecision();
	return {
		recordDecision,
		resolvedAt,
		pending,
		nextDelegation,
		nextWorkOrder,
		heldBy,
		heldWorkItemId,
		delegationResolutionClaimId,
	};
}

export type DelegationApprovalDecision = Awaited<
	ReturnType<typeof decideDelegationApproval>
>;

export async function closeAlreadyInProgress(
	context: BaseContext,
	input: DelegationApprovalInput,
	{
		resolvedAt,
		pending,
		nextDelegation,
		recordDecision,
	}: DelegationApprovalDecision,
	holder: NonNullable<Awaited<ReturnType<typeof findForeignActiveAttempt>>>,
	workItemId: string,
) {
	const detail = `Approved, but Work Item ${workItemId} is already being worked on (attempt ${holder.id}, started ${holder.startedAt}). The tedi was not started, so the Work has one writer.`;
	const closed = await transitionKernelRuntimeRunStatus(context.db, {
		id: input.run.id,
		organizationId: input.organizationId,
		fromStatus: input.run.status,
		expectedUpdatedAt: resolvedAt,
		patch: {
			status: "canceled",
			progressValue: 100,
			progressLabel: "Already in progress",
			progressDetail: detail,
			latestEventKind: "approval.resolved",
			latestEventAt: resolvedAt,
			preview: detail,
			completedAt: resolvedAt,
			updatedAt: resolvedAt,
			metadata: toJsonRecord({
				...pending.metadata,
				homeDelegation: {
					...nextDelegation,
					inProgressAttemptId: holder.id,
				},
			}),
		},
	});
	if (!closed)
		throw createError(
			ErrorCodes.CONFLICT,
			"Home run changed while the approval was being resolved; reload before continuing",
		);
	await recordDecision(true);
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.run.id,
		organizationId: input.organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? input.run),
		assignments: [],
	};
}

export async function applyDelegationRejection(
	context: BaseContext,
	input: DelegationApprovalInput,
	{ resolvedAt, pending, nextDelegation }: DelegationApprovalDecision,
) {
	const rejected = await transitionKernelRuntimeRunStatus(context.db, {
		id: input.run.id,
		organizationId: input.organizationId,
		fromStatus: input.run.status,
		expectedUpdatedAt: resolvedAt,
		patch: {
			status: "canceled",
			progressValue: 100,
			progressLabel: "Rejected",
			progressDetail: "Delegation rejected by operator",
			latestEventKind: "approval.resolved",
			latestEventAt: resolvedAt,
			preview: "Delegation rejected by operator.",
			completedAt: resolvedAt,
			updatedAt: resolvedAt,
			metadata: toJsonRecord({
				...pending.metadata,
				homeDelegation: nextDelegation,
			}),
		},
	});
	if (!rejected)
		throw createError(
			ErrorCodes.CONFLICT,
			"Home run changed while the rejection was being resolved; reload before continuing",
		);
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.run.id,
		organizationId: input.organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? input.run),
		assignments: [],
	};
}
