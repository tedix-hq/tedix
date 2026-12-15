import { delegationApprovalScopeDigest } from "./delegation-approval-resume";
import { staleDelegationResolutionTakeover } from "./delegation-resolution-recovery";
import { ORPCError } from "@orpc/server";
import {
	workstationDispatchIdentity,
	inspectWorkstationDispatchAdmission,
} from "../kernel/workstation-dispatch";
import { reviewDelegationAutonomy } from "./delegation-autonomy-review";
import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { ExecutionRequirementSchema } from "@tedix/api-contract/schemas/execution-evidence";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlanAssignmentApprovalResult } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
	createDelegationWorkItem,
	homeRequestingPerson,
	findForeignActiveAttempt,
} from "../kernel/delegation-work-item";
import { directDelegationDispatchContent } from "../kernel/delegation-dispatch-staleness";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import {
	compareAndTouchKernelRuntimeRun,
	markHomeDelegationResolutionAdmissionFailed,
} from "@tedix/db/queries/kernel-delegation-resolution-claims";
import {
	parseApprovedHomeDelegationResumeScope,
	beginApprovedHomeDelegationResumeDispatch,
	recordApprovedHomeDelegationResumeDispatch,
	recordApprovedHomeDelegationResumeStopOutcome,
} from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import {
	updateKernelRuntimeRunForOrg,
	transitionKernelRuntimeRunStatus,
} from "@tedix/db/queries/kernel-run-updates";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { renderDelegationWorkOrderMessage } from "../kernel/delegation-work-order";
import {
	errorMessage,
	isTerminalHomeRunStatus,
	nonNullRecord,
	nowIso,
	offsetIso,
	predictAgentRunId,
	stringFromPayload,
	withTimeout,
} from "../kernel/runtime-shared";
import {
	insertKernelRuntimeEvent,
	recordHomeDelegationDispatchFailure,
} from "../kernel/run-store";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { requestRunAbort } from "../../../kernel/runtime-submission-bridge";
import { toJsonRecord } from "@tedix/db/utils/json";
import { kernelDelegateRunner, kernelChildStopper } from "./delegation-runners";
import {
	readKernelUserMessageContent,
	resolveKernelDelegateTarget,
} from "./run-reads-streams";
import {
	approvedExecutionWorkOrder,
	kernelDelegationRecommendationFromRun,
} from "./delegation-work-order";
import { internalDelegationContext } from "./delegation-context";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";

/**
 * Who approved this dispatch: the approval tedi, or the operator who clicked
 * the card. A policy release names no one, so it never stands in for the
 * approval that high-risk Work needs.
 */
async function delegationApprover(
	context: BaseContext,
	input: {
		organizationId: string;
		resolvedBy?: { type: string; id: string };
		recordedApproval?: { resolvedBy: Record<string, unknown> | null };
	},
): Promise<{ type: "user" | "tedi"; id: string } | undefined> {
	const resolvedBy = input.recordedApproval
		? input.recordedApproval.resolvedBy
		: input.resolvedBy;
	if (resolvedBy)
		return resolvedBy.type === "tedi" &&
			typeof resolvedBy.id === "string" &&
			resolvedBy.id
			? { type: "tedi", id: resolvedBy.id }
			: undefined;
	const person = await homeRequestingPerson(context, input.organizationId);
	return person ? { type: "user", id: person.id } : undefined;
}

export async function respondKernelDelegationRecommendationApprovalCore(
	context: BaseContext,
	input: {
		decision: "approve" | "reject";
		note?: string;
		organizationId: string;
		run: KernelRuntimeRun;
		/**
		 * The held Work Item an agent approver admitted
		 * (`homeDelegation.agentReview.workItemId`). Reused so its approval
		 * receipt satisfies admission, instead of minting a new item.
		 */
		approvedWorkItemId?: string;
		/** Who resolved: the operator (default) or the approval tedi. */
		resolvedBy?: { type: "user" | "tedi" | "policy"; id: string };
		/**
		 * Start a capacity-deferred delegation. Its authority was settled when
		 * the turn decided `auto`; only the target's free slot was pending.
		 */
		capacityRelease?: true;
		/** Server-validated existing decision; never accepted from an approval request. */
		recordedApproval?: {
			claimId: string;
			eventId: string;
			resolvedAt: string;
			workOrder: Record<string, unknown>;
			resolvedBy: Record<string, unknown> | null;
			resolution: string | null;
		};
	},
): Promise<{
	run: HomeRun;
	assignments: HomePlanAssignmentApprovalResult[];
}> {
	if (isTerminalHomeRunStatus(input.run.status))
		throw createError(
			ErrorCodes.CONFLICT,
			"Terminal Home run cannot resolve a delegation approval",
		);
	const normalMarker = nonNullRecord(
		nonNullRecord(input.run.metadata)?.homeDelegationResolutionClaim,
	);
	const delegationResolutionClaimId = input.recordedApproval
		? undefined
		: crypto.randomUUID();
	const resumeMarker = nonNullRecord(
		nonNullRecord(input.run.metadata)?.homeDelegationResume,
	);
	if (input.recordedApproval) {
		if (
			input.decision !== "approve" ||
			input.note !== undefined ||
			input.resolvedBy ||
			!resumeMarker ||
			resumeMarker.claimId !== input.recordedApproval.claimId ||
			resumeMarker.approvalEventId !== input.recordedApproval.eventId ||
			resumeMarker.approvalResolvedAt !== input.recordedApproval.resolvedAt ||
			resumeMarker.workItemId !== input.approvedWorkItemId ||
			resumeMarker.phase !== "claimed"
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Recorded approval continuation has no current claim",
			);
		}
	} else if (resumeMarker) {
		throw createError(
			ErrorCodes.CONFLICT,
			"An existing recorded approval continuation owns this delegation",
		);
	}
	if (input.resolvedBy?.type === "policy" && !input.capacityRelease) {
		const review = await reviewDelegationAutonomy(context, input.run);
		if (input.decision !== "approve" || !review.allowed)
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Autonomy policy refused release: ${review.reason}`,
			);
	}
	const pending = kernelDelegationRecommendationFromRun(
		input.run,
		input.capacityRelease ? "deferred" : "needs_approval",
	);
	if (!pending) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${input.run.id} is not waiting on a delegation approval.`,
		);
	}
	const resolutionStatus = stringFromPayload(
		pending.delegation.resolutionStatus,
	);
	if (resolutionStatus && !input.recordedApproval) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${input.run.id} delegation approval is already "${resolutionStatus}".`,
		);
	}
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
				stringFromPayload(nonNullRecord(pending.metadata)?.workItemId) ??
				stringFromPayload(nonNullRecord(input.run.runtimeMetadata)?.workItemId))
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
	// A finished decision keeps its one recorded receipt.
	if (!input.recordedApproval && !finishing)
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
				dispatch: heldBy
					? "home-delegation-already-in-progress"
					: input.decision === "approve"
						? "home-delegation-approved"
						: "home-delegation-rejected",
			},
			createdAt: resolvedAt,
		});
	const closeAlreadyInProgress = async (
		holder: NonNullable<Awaited<ReturnType<typeof findForeignActiveAttempt>>>,
		workItemId: string,
	) => {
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
		const updatedRun = await getKernelRuntimeRun(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
		});
		return {
			run: normalizeHomeRunRecord(updatedRun ?? input.run),
			assignments: [],
		};
	};
	if (heldBy && heldWorkItemId)
		return closeAlreadyInProgress(heldBy, heldWorkItemId);
	const releaseFailedAdmission = async () => {
		if (!delegationResolutionClaimId) return;
		try {
			await markHomeDelegationResolutionAdmissionFailed(context.db, {
				organizationId: input.organizationId,
				runId: input.run.id,
				expectedClaimId: delegationResolutionClaimId,
				now: nowIso(),
			});
		} catch (error) {
			// A failed release leaves the owner locked; preserve the original admission error.
			console.warn(
				"[kernelRuntime] admission failure ownership receipt unavailable",
				errorMessage(error),
			);
		}
	};
	const admitApprovedDelegationWork = async (
		work: Parameters<typeof createDelegationWorkItem>[1],
	) => {
		try {
			const riskApprovedBy = await delegationApprover(context, input);
			return {
				workItemId: await createDelegationWorkItem(context, {
					...work,
					...(riskApprovedBy ? { riskApprovedBy } : {}),
				}),
				holder: null,
			};
		} catch (error) {
			if (
				!(error instanceof ORPCError) ||
				error.code !== ErrorCodes.CONFLICT ||
				nonNullRecord(error.data)?.rejectionCode !== "already_running" ||
				!work.workItemId
			) {
				await releaseFailedAdmission();
				throw error;
			}
			// Admission is authoritative: another executor may claim after the preflight read.
			const holder = await findForeignActiveAttempt(context, {
				assigneeTediId: pending.targetTediId,
				homeRunId: input.run.id,
				organizationId: input.organizationId,
				workItemId: work.workItemId,
				now: nowIso(),
			});
			if (!holder) {
				await releaseFailedAdmission();
				throw error;
			}
			return { workItemId: work.workItemId, holder };
		}
	};
	if (input.decision === "reject") {
		await updateKernelRuntimeRunForOrg(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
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
		const updatedRun = await getKernelRuntimeRun(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
		});
		return {
			run: normalizeHomeRunRecord(updatedRun ?? input.run),
			assignments: [],
		};
	}
	const target = await resolveKernelDelegateTarget(context, {
		delegateToTediId: pending.targetTediId,
		organizationId: input.organizationId,
	});
	const sourceContent =
		(await readKernelUserMessageContent(context, {
			conversationId: input.run.conversationId,
			organizationId: input.organizationId,
			runId: input.run.id,
		})) ??
		stringFromPayload(pending.workOrder.sourceContent) ??
		"Complete the approved Home delegation work order.";
	const approvedMetadata = {
		...pending.metadata,
		homeDelegation: nextDelegation,
		delegationWorkOrder: nextWorkOrder,
	};
	const stopCanceledAcknowledgedChild = async (
		scope: NonNullable<
			ReturnType<typeof parseApprovedHomeDelegationResumeScope>
		>,
		actualChildRunId: string,
		childConversationId: string | null,
	) => {
		if (actualChildRunId !== scope.expectedChildRunId) return;
		const stopAttemptId = crypto.randomUUID();
		const proof = { ...scope, stopAttemptId };
		if (
			!(await recordApprovedHomeDelegationResumeStopOutcome(context.db, {
				...proof,
				outcome: "attempted",
				now: nowIso(),
			}))
		)
			return;
		await requestRunAbort(context.db, {
			organizationId: scope.organizationId,
			runId: actualChildRunId,
			reason: "Parent Home run canceled before the child acknowledgement",
		});
		const stop = kernelChildStopper({
			context,
			organizationId: scope.organizationId,
			delegatedTediId: scope.targetTediId,
			childRunId: actualChildRunId,
			childConversationId,
			reason: "Parent Home run canceled by operator",
		});
		context.waitUntil?.(
			stop
				.then(
					(result) =>
						recordApprovedHomeDelegationResumeStopOutcome(context.db, {
							...proof,
							outcome:
								result.outcome === "succeeded"
									? "succeeded"
									: result.outcome === "failed"
										? "failed"
										: "unknown",
							error: result.error,
							now: nowIso(),
						}),
					(error) =>
						recordApprovedHomeDelegationResumeStopOutcome(context.db, {
							...proof,
							outcome: "unknown",
							error: errorMessage(error),
							now: nowIso(),
						}),
				)
				.then(() => undefined)
				.catch((error) =>
					console.warn(
						"[kernelRuntime] child stop receipt unavailable",
						errorMessage(error),
					),
				),
		);
		try {
			await withTimeout(stop, 3000, "Canceled Home child stop");
		} catch (error) {
			await recordApprovedHomeDelegationResumeStopOutcome(context.db, {
				...proof,
				outcome: "unknown",
				error: errorMessage(error),
				now: nowIso(),
			});
		}
	};
	const recordPolicyFyi = async (
		workItemId: string | null,
		childRunId: string,
		outcome: string,
	) => {
		if (input.resolvedBy?.type !== "policy" || !workItemId) return;
		await recordDelegationFyi(context.db, {
			orgId: input.organizationId,
			workItemId,
			at: resolvedAt,
			fyi: {
				classId: `delegation:${nonNullRecord(pending.metadata.kernelRoute)?.effortClass ?? "unknown"}`,
				homeRunId: input.run.id,
				childRunId,
				tediId: pending.targetTediId,
				tediName: String(pending.workOrder.targetTediLabel ?? "tedi"),
				task: String(pending.workOrder.objective ?? sourceContent),
				outcome,
			},
		});
	};
	const approvedExecutionRequirement = ExecutionRequirementSchema.safeParse(
		nonNullRecord(nextWorkOrder)?.executionRequirement,
	);
	if (!approvedExecutionRequirement.success) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Approved delegation work order has no valid execution requirement",
		);
	}
	if (!target)
		throw createError(ErrorCodes.NOT_FOUND, "Delegated tedi not found");
	if (approvedExecutionRequirement.data.surface === "workstation") {
		const identity = workstationDispatchIdentity({
			homeRunId: input.run.id,
			target,
		});
		const requestedWorkItemId =
			input.approvedWorkItemId ??
			stringFromPayload(nonNullRecord(approvedMetadata)?.workItemId) ??
			stringFromPayload(nonNullRecord(input.run.runtimeMetadata)?.workItemId);
		if (requestedWorkItemId)
			try {
				await inspectWorkstationDispatchAdmission(context, {
					organizationId: input.organizationId,
					workItemId: requestedWorkItemId,
					targetTediId: target.id,
					runtimeRunId: identity.runtimeRunId,
					now: resolvedAt,
				});
			} catch (error) {
				await releaseFailedAdmission();
				throw error;
			}
		const admission = await admitApprovedDelegationWork({
			autonomyClass:
				input.resolvedBy?.type === "policy"
					? `delegation:${nonNullRecord(pending.metadata.kernelRoute)?.effortClass ?? "unknown"}`
					: undefined,
			assigneeTediId: pending.targetTediId,
			childRunId: identity.runtimeRunId,
			content: sourceContent,
			conversationId: input.run.conversationId,
			createdAt: resolvedAt,
			executionRequirement: approvedExecutionRequirement.data,
			homeRunId: input.run.id,
			organizationId: input.organizationId,
			objectiveId:
				stringFromPayload(
					nonNullRecord(input.run.runtimeMetadata)?.objectiveId,
				) ?? stringFromPayload(nonNullRecord(input.run.metadata)?.objectiveId),
			workItemId: requestedWorkItemId,
		});
		if (admission.holder)
			return closeAlreadyInProgress(admission.holder, admission.workItemId);
		const workstationWorkItemId = admission.workItemId;
		const dispatch = await runWorkstationWorkOrderDispatch(context, {
			content: sourceContent,
			conversationId: input.run.conversationId,
			delegateToTediId: pending.targetTediId,
			existingMetadata: approvedMetadata,
			existingRuntimeMetadata: nonNullRecord(input.run.runtimeMetadata),
			organizationId: input.organizationId,
			runId: input.run.id,
			trigger:
				input.resolvedBy?.type === "policy"
					? "policy-auto-approval"
					: input.resolvedBy?.type === "tedi"
						? "agent-approval"
						: "human-approval",
			userMessageId: input.run.inputMessageId ?? `${input.run.id}:input`,
			workItemId: workstationWorkItemId,
			workOrder: nextWorkOrder,
		});
		if (input.recordedApproval && dispatch.status === "dispatched") {
			const scope = parseApprovedHomeDelegationResumeScope({
				organizationId: input.organizationId,
				runId: input.run.id,
				conversationId: input.run.conversationId,
				metadata: input.run.metadata,
			});
			if (scope)
				await stopCanceledAcknowledgedChild(
					scope,
					dispatch.childRunId,
					dispatch.childConversationId ?? null,
				);
		}
		await recordPolicyFyi(
			workstationWorkItemId,
			dispatch.childRunId,
			dispatch.status,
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
	const clientRequestId = `${input.run.id}:approved:${pending.targetTediId}`;
	const predictedChildRunId = predictAgentRunId({
		clientRequestId,
		tediId: pending.targetTediId,
	});
	const requestedDelegationWorkItemId =
		input.approvedWorkItemId ??
		stringFromPayload(nonNullRecord(approvedMetadata)?.workItemId) ??
		stringFromPayload(nonNullRecord(input.run.runtimeMetadata)?.workItemId);
	const admission = await admitApprovedDelegationWork({
		autonomyClass:
			input.resolvedBy?.type === "policy"
				? `delegation:${nonNullRecord(pending.metadata.kernelRoute)?.effortClass ?? "unknown"}`
				: undefined,
		assigneeTediId: pending.targetTediId,
		childRunId: predictedChildRunId,
		content: sourceContent,
		conversationId: input.run.conversationId,
		createdAt: resolvedAt,
		executionRequirement: approvedExecutionRequirement.data,
		homeRunId: input.run.id,
		organizationId: input.organizationId,
		objectiveId:
			stringFromPayload(
				nonNullRecord(input.run.runtimeMetadata)?.objectiveId,
			) ?? stringFromPayload(nonNullRecord(input.run.metadata)?.objectiveId),
		workItemId: requestedDelegationWorkItemId,
	});
	if (admission.holder)
		return closeAlreadyInProgress(admission.holder, admission.workItemId);
	const delegationWorkItemId = admission.workItemId;
	if (requestedDelegationWorkItemId && !delegationWorkItemId) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Work Item ${requestedDelegationWorkItemId} is unavailable for this delegation`,
		);
	}
	const approvedDispatchMetadata = {
		...approvedMetadata,
		...(delegationWorkItemId
			? {
					workItemId: delegationWorkItemId,
				}
			: {}),
	};
	const workOrderDispatchContent = renderDelegationWorkOrderMessage({
		fallbackContent: sourceContent,
		fallbackWorkOrderId: `work-order:${input.run.id}`,
		label: "DELEGATION",
		workOrder: nextWorkOrder,
	});
	// A run a person started with a tedi they picked resumes inside that
	// conversation's tedi session, with the person's message as written.
	const pickedByPerson =
		nonNullRecord(input.run.metadata)?.pickedByPerson === true;
	const childDispatchContent = pickedByPerson
		? sourceContent
		: delegationWorkItemId
			? directDelegationDispatchContent({
					content: workOrderDispatchContent,
					delegateToTediId: pending.targetTediId,
					homeRunId: input.run.id,
					workItemId: delegationWorkItemId,
				})
			: workOrderDispatchContent;
	const internalContext = internalDelegationContext(
		context,
		input.organizationId,
	);
	const resumeScope = input.recordedApproval
		? parseApprovedHomeDelegationResumeScope({
				organizationId: input.organizationId,
				runId: input.run.id,
				conversationId: input.run.conversationId,
				metadata: input.run.metadata,
			})
		: null;
	if (
		input.recordedApproval &&
		(!resumeScope ||
			resumeScope.targetTediId !== pending.targetTediId ||
			resumeScope.expectedChildRunId !== predictedChildRunId ||
			resumeScope.workItemId !== delegationWorkItemId ||
			!context.waitUntil)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Recorded approval cannot retain this dispatch scope",
		);
	if (
		resumeScope &&
		!(await beginApprovedHomeDelegationResumeDispatch(context.db, {
			...resumeScope,
			targetTediId: pending.targetTediId,
			expectedChildRunId: predictedChildRunId,
			now: nowIso(),
		}))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Recorded approval dispatch was canceled or already started",
		);
	const childDispatch = kernelDelegateRunner({
		context: internalContext,
		childRunId: clientRequestId,
		content: childDispatchContent,
		delegateToTediId: pending.targetTediId,
		pickedByPerson,
		chatModelRef: stringFromPayload(
			nonNullRecord(input.run.metadata)?.modelRef,
		),
		metadata: toJsonRecord({
			source: "kernelRuntime.respondApproval",
			homeConversationId: input.run.conversationId,
			homeRunId: input.run.id,
			homeMessageId: input.run.inputMessageId ?? `${input.run.id}:input`,
			delegationWorkOrder: nextWorkOrder,
			executionSurface: approvedExecutionRequirement.data.surface,
			...(nonNullRecord(input.run.runtimeMetadata)?.requiredProofKind === "code"
				? { requiredProofKind: "code" }
				: {}),
			dispatchTrigger:
				input.resolvedBy?.type === "policy"
					? "policy-auto-approval"
					: input.resolvedBy?.type === "tedi"
						? "agent-approval"
						: "human-approval",
			...(delegationWorkItemId
				? {
						workItemId: delegationWorkItemId,
					}
				: {}),
		}),
	});
	let deliveryUnknown = false;
	const childResult = await withTimeout(
		childDispatch,
		KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
		"Home approved delegation dispatch",
	).catch((error) => {
		deliveryUnknown = true;
		return {
			childRunId: predictedChildRunId,
			childConversationId: undefined,
			error: errorMessage(error),
			status: "failed" as const,
		};
	});
	if (resumeScope) {
		const initialReceipt = recordApprovedHomeDelegationResumeDispatch(
			context.db,
			{
				...resumeScope,
				expectedChildRunId: predictedChildRunId,
				observedChildRunId: deliveryUnknown ? null : childResult.childRunId,
				childConversationId: childResult.childConversationId ?? null,
				outcome: deliveryUnknown
					? "unknown"
					: childResult.status === "failed"
						? "failed"
						: "acknowledged",
				error: childResult.error,
				now: nowIso(),
			},
		);
		if (deliveryUnknown) {
			const lateReceipt = initialReceipt
				.catch(() => undefined)
				.then(() => childDispatch)
				.then(
					async (actual) => {
						await recordApprovedHomeDelegationResumeDispatch(context.db, {
							...resumeScope,
							expectedChildRunId: predictedChildRunId,
							observedChildRunId: actual.childRunId,
							childConversationId: actual.childConversationId ?? null,
							outcome: actual.status === "failed" ? "failed" : "acknowledged",
							error: actual.error,
							now: nowIso(),
						});
						if (actual.status !== "failed")
							await stopCanceledAcknowledgedChild(
								resumeScope,
								actual.childRunId,
								actual.childConversationId ?? null,
							);
					},
					() => undefined,
				);
			context.waitUntil?.(
				lateReceipt.catch((error) =>
					console.warn(
						"[kernelRuntime] late dispatch receipt could not be retained",
						errorMessage(error),
					),
				),
			);
		}
		const recorded = await initialReceipt;
		if (!deliveryUnknown && childResult.status !== "failed")
			await stopCanceledAcknowledgedChild(
				resumeScope,
				childResult.childRunId,
				childResult.childConversationId ?? null,
			);
		if (!recorded.run)
			throw createError(
				ErrorCodes.CONFLICT,
				"Dispatch outcome could not be retained; delivery must not be repeated",
			);
		return { run: normalizeHomeRunRecord(recorded.run), assignments: [] };
	}

	await recordPolicyFyi(
		delegationWorkItemId,
		childResult.childRunId,
		childResult.status,
	);
	if (childResult.status === "failed") {
		await recordHomeDelegationDispatchFailure(context, {
			childConversationId: childResult.childConversationId,
			childRunId: childResult.childRunId,
			conversationId: input.run.conversationId,
			delegatedTediId: pending.targetTediId,
			error: childResult.error ?? "Delegated child dispatch failed",
			existingMetadata: approvedDispatchMetadata,
			organizationId: input.organizationId,
			runId: input.run.id,
		});
	} else {
		await updateKernelRuntimeRunForOrg(context.db, {
			id: input.run.id,
			organizationId: input.organizationId,
			patch: {
				status: "queued",
				delegatedTediId: pending.targetTediId,
				childRunId: childResult.childRunId,
				childConversationId: childResult.childConversationId ?? null,
				progressValue: 24,
				progressLabel: "Dispatched",
				progressDetail: "Delegation work order delivered to the target tedi",
				latestEventKind: "run.started",
				latestEventAt: resolvedAt,
				preview:
					"Delegation work order dispatched to the target tedi; progress will stream into this work card.",
				completedAt: null,
				startedAt: resolvedAt,
				updatedAt: resolvedAt,
				metadata: toJsonRecord({
					...approvedDispatchMetadata,
					childConversationId: childResult.childConversationId ?? null,
					childRunId: childResult.childRunId,
					delegatedTediId: pending.targetTediId,
					delegationStatus: "queued",
					homeApprovedDispatch: {
						childRunId: childResult.childRunId,
						dispatchedAt: resolvedAt,
						source: "kernelRuntime.respondApproval",
						...(delegationWorkItemId
							? {
									workItemId: delegationWorkItemId,
								}
							: {}),
					},
				}),
			},
		});
	}
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.run.id,
		organizationId: input.organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? input.run),
		assignments: [],
	};
}
