import { ExecutionRequirementSchema } from "@tedix/api-contract/schemas/execution-requirement";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { nonNullRecord, stringFromPayload } from "../kernel/runtime-shared";
import { cloudPushRefusal } from "../kernel/delegation-request-classifiers";
import type { DelegationApprovalDecision } from "./delegation-approval-decide";
import type { DelegationApprovalInput } from "./delegation-approval-load";
import {
	readKernelUserMessageContent,
	resolveKernelDelegateTarget,
} from "./run-reads-streams";

export type ApprovedDelegationDispatch = Awaited<
	ReturnType<typeof prepareApprovedDelegationDispatch>
>;

export async function prepareApprovedDelegationDispatch(
	context: BaseContext,
	input: DelegationApprovalInput,
	{ pending, nextDelegation, nextWorkOrder }: DelegationApprovalDecision,
) {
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
	const pushRefusal = cloudPushRefusal(
		sourceContent,
		target.repoConfig?.repoUrl,
		approvedExecutionRequirement.data,
	);
	if (pushRefusal) throw createError(ErrorCodes.FORBIDDEN, pushRefusal);
	return {
		target,
		sourceContent,
		approvedMetadata,
		approvedExecutionRequirement,
	};
}
