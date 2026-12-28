import { inspectWorkstationDispatchAdmission } from "../kernel/workstation-dispatch-admission";
import { workstationDispatchIdentity } from "../kernel/workstation-dispatch-identity";
import { type BaseContext } from "../../orpc";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { parseApprovedHomeDelegationResumeScope } from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import { nonNullRecord } from "../kernel/runtime-shared";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";
import type { DelegationApprovalInput } from "./delegation-approval-load";
import {
	closeAlreadyInProgress,
	type DelegationApprovalDecision,
} from "./delegation-approval-decide";
import {
	recordPolicyFyi,
	stopCanceledAcknowledgedChild,
} from "./delegation-approval-notify";
import type { DelegationApprovalAdmission } from "./delegation-approval-admission";
import type { ApprovedDelegationDispatch } from "./delegation-approval-dispatch";
import { optionalString } from "@tedix/worker-kit/text";

export async function applyWorkstationDelegationApproval(
	context: BaseContext,
	input: DelegationApprovalInput,
	decision: DelegationApprovalDecision,
	{
		target,
		sourceContent,
		approvedMetadata,
		approvedExecutionRequirement,
	}: ApprovedDelegationDispatch,
	{
		admitApprovedDelegationWork,
		releaseFailedAdmission,
	}: DelegationApprovalAdmission,
) {
	const { pending, resolvedAt, nextWorkOrder, recordDecision } = decision;
	const identity = workstationDispatchIdentity({
		homeRunId: input.run.id,
		target,
	});
	const requestedWorkItemId =
		input.approvedWorkItemId ??
		optionalString(nonNullRecord(approvedMetadata)?.workItemId) ??
		optionalString(nonNullRecord(input.run.runtimeMetadata)?.workItemId);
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
			optionalString(nonNullRecord(input.run.runtimeMetadata)?.objectiveId) ??
			optionalString(nonNullRecord(input.run.metadata)?.objectiveId),
		workItemId: requestedWorkItemId,
	});
	if (admission.holder)
		return closeAlreadyInProgress(
			context,
			input,
			decision,
			admission.holder,
			admission.workItemId,
		);
	const workstationWorkItemId = admission.workItemId;
	const dispatch = await runWorkstationWorkOrderDispatch(context, {
		beforeEnqueue: recordDecision,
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
				context,
				scope,
				dispatch.childRunId,
				dispatch.childConversationId ?? null,
			);
	}
	await recordPolicyFyi(
		context,
		input,
		decision,
		sourceContent,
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
