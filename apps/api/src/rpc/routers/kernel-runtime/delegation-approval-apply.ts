import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { KERNEL_DELEGATE_ENQUEUE_BUDGET_MS } from "../kernel/delegation-enqueue";
import { directDelegationDispatchContent } from "../kernel/delegation-dispatch-staleness";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import {
	parseApprovedHomeDelegationResumeScope,
	beginApprovedHomeDelegationResumeDispatch,
	recordApprovedHomeDelegationResumeDispatch,
} from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { renderDelegationWorkOrderMessage } from "../kernel/delegation-request";
import {
	errorMessage,
	nonNullRecord,
	nowIso,
	predictAgentRunId,
} from "../kernel/runtime-shared";
import { recordHomeDelegationDispatchFailure } from "../kernel/run-store-dispatch-failure";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { toJsonRecord } from "@tedix/db/utils/json";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { kernelDelegateRunner } from "./delegation-runners";
import {
	prepareDelegationApprovalAdmission,
	type DelegationApprover,
} from "./delegation-approval-admission";
import { internalDelegationContext } from "./delegation-context";
import type { DelegationApprovalInput } from "./delegation-approval-load";
import {
	closeAlreadyInProgress,
	type DelegationApprovalDecision,
} from "./delegation-approval-decide";
import { prepareApprovedDelegationDispatch } from "./delegation-approval-dispatch";
import {
	recordPolicyFyi,
	stopCanceledAcknowledgedChild,
} from "./delegation-approval-notify";
import { applyWorkstationDelegationApproval } from "./delegation-approval-workstation";
import { optionalString } from "@tedix/worker-kit/text";

export async function applyDelegationApproval(
	context: BaseContext,
	input: DelegationApprovalInput,
	decision: DelegationApprovalDecision,
	delegationApprover: DelegationApprover,
) {
	const { pending, resolvedAt, nextWorkOrder, recordDecision } = decision;
	const admissionHandlers = prepareDelegationApprovalAdmission(
		context,
		input,
		decision,
		delegationApprover,
	);
	const dispatch = await prepareApprovedDelegationDispatch(
		context,
		input,
		decision,
	).catch(async (error: unknown) => {
		await admissionHandlers.releaseFailedAdmission();
		throw error;
	});
	const { sourceContent, approvedMetadata, approvedExecutionRequirement } =
		dispatch;
	if (approvedExecutionRequirement.data.surface === "workstation")
		return applyWorkstationDelegationApproval(
			context,
			input,
			decision,
			dispatch,
			admissionHandlers,
		);
	const { admitApprovedDelegationWork } = admissionHandlers;
	const clientRequestId = `${input.run.id}:approved:${pending.targetTediId}`;
	const predictedChildRunId = predictAgentRunId({
		clientRequestId,
		tediId: pending.targetTediId,
	});
	const requestedDelegationWorkItemId =
		input.approvedWorkItemId ??
		optionalString(nonNullRecord(approvedMetadata)?.workItemId) ??
		optionalString(nonNullRecord(input.run.runtimeMetadata)?.workItemId);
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
			optionalString(nonNullRecord(input.run.runtimeMetadata)?.objectiveId) ??
			optionalString(nonNullRecord(input.run.metadata)?.objectiveId),
		workItemId: requestedDelegationWorkItemId,
	});
	if (admission.holder)
		return closeAlreadyInProgress(
			context,
			input,
			decision,
			admission.holder,
			admission.workItemId,
		);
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
	await recordDecision();
	const childDispatch = kernelDelegateRunner({
		context: internalContext,
		childRunId: clientRequestId,
		content: childDispatchContent,
		delegateToTediId: pending.targetTediId,
		pickedByPerson,
		chatModelRef: optionalString(nonNullRecord(input.run.metadata)?.modelRef),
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
								context,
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
				context,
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
		context,
		input,
		decision,
		sourceContent,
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
