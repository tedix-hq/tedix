import { reviewDelegationAutonomy } from "./delegation-autonomy-review";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	isTerminalHomeRunStatus,
	nonNullRecord,
} from "../kernel/runtime-shared";
import { kernelDelegationRecommendationFromRun } from "./delegation-work-order";
import { optionalString } from "@tedix/worker-kit/text";

export type DelegationApprovalInput = {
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
};

export async function loadAndAuthorizeDelegationApproval(
	context: BaseContext,
	input: DelegationApprovalInput,
) {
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
			ErrorCodes.CONFLICT,
			`Home run ${input.run.id} is not waiting on a delegation approval.`,
		);
	}
	const resolutionStatus = optionalString(pending.delegation.resolutionStatus);
	if (resolutionStatus && !input.recordedApproval) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${input.run.id} delegation approval is already "${resolutionStatus}".`,
		);
	}
	return { normalMarker, pending, delegationResolutionClaimId };
}
