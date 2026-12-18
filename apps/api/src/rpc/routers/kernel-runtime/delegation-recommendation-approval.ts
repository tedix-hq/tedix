import { type BaseContext } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlanAssignmentApprovalResult } from "@tedix/api-contract/schemas/kernel-runtime";
import { homeRequestingPerson } from "../kernel/delegation-request-context";
import type { DelegationApprovalInput } from "./delegation-approval-load";
import { loadAndAuthorizeDelegationApproval } from "./delegation-approval-load";
import {
	applyDelegationRejection,
	closeAlreadyInProgress,
	decideDelegationApproval,
} from "./delegation-approval-decide";
import { applyDelegationApproval } from "./delegation-approval-apply";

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
	input: DelegationApprovalInput,
): Promise<{
	run: HomeRun;
	assignments: HomePlanAssignmentApprovalResult[];
}> {
	const loaded = await loadAndAuthorizeDelegationApproval(context, input);
	const decision = await decideDelegationApproval(context, input, loaded);
	const { heldBy, heldWorkItemId } = decision;
	if (heldBy && heldWorkItemId)
		return closeAlreadyInProgress(
			context,
			input,
			decision,
			heldBy,
			heldWorkItemId,
		);
	if (input.decision === "reject")
		return applyDelegationRejection(context, input, decision);
	return applyDelegationApproval(context, input, decision, delegationApprover);
}
