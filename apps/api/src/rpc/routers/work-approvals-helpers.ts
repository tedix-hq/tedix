import type { WorkPrincipalTypeSchema } from "@tedix/api-contract/schemas/work-item-fields";
import type { getWorkAdmissionSpecifications } from "@tedix/db/queries/work-items/admission-specifications";
import type {
	getWorkApprovalProposal,
	listWorkApprovalInbox,
} from "@tedix/db/queries/work-items/approval-reads";
import type { decideWorkApproval } from "@tedix/db/queries/work-items/approvals";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type * as z from "zod";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { rethrowWorkControlError } from "./work-items/work-item-errors";

export function rethrowApprovalError(error: unknown): never {
	return rethrowWorkControlError(error, { invalidPrincipal: "forbidden" });
}

type ApprovalProposalRow = NonNullable<
	Awaited<ReturnType<typeof getWorkApprovalProposal>>
>;

export function proposalOutput(row: ApprovalProposalRow) {
	if (row.expiresAt === null) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Stored Work approval is missing its required expiry",
		);
	}
	return {
		id: row.id,
		orgId: row.orgId,
		workItemId: row.workItemId,
		workItemVersion: row.workItemVersion,
		action: row.action,
		proposal: row.proposal,
		authorityKey: row.authorityKey,
		approverType: row.approverType,
		approverId: row.approverId,
		requestRationale: row.rationale,
		// Risk-admission requests Tedix opens itself persist a `system` requester;
		// the read contract admits every principal type while writes stay gated
		// to credential actors.
		requestedByType: row.requesterType as z.infer<
			typeof WorkPrincipalTypeSchema
		>,
		requestedById: row.requesterId,
		requestedBySessionId: row.requesterSessionId,
		status: row.status,
		requestedAt: row.createdAt,
		expiresAt: row.expiresAt,
		resolvedAt: row.resolvedAt,
		version: row.version,
	};
}

type ApprovalDecisionRow = NonNullable<
	Awaited<ReturnType<typeof decideWorkApproval>>
>;

export function decisionOutput(row: ApprovalDecisionRow) {
	return {
		id: row.id,
		proposalId: row.proposalId,
		resolvedProposalVersion: row.resolvedProposalVersion,
		decision: row.decision,
		deciderType: row.deciderType,
		deciderId: row.deciderId,
		rationale: row.rationale,
		decidedAt: row.decidedAt,
	};
}

export function approvalListRowOutput(
	row: Awaited<ReturnType<typeof listWorkApprovalInbox>>["data"][number],
	specifications: Awaited<ReturnType<typeof getWorkAdmissionSpecifications>>,
) {
	const admissionSpecification = specifications.get(row.workItem.id);
	if (!admissionSpecification || row.proposal.expiresAt === null) {
		console.warn("[work-approval] skipped incomplete list row", {
			orgId: row.proposal.orgId,
			workItemId: row.workItem.id,
			proposalId: row.proposal.id,
			reason: admissionSpecification
				? "missing_expiry"
				: "missing_admission_specification",
		});
		return null;
	}
	return {
		proposal: proposalOutput(row.proposal),
		effectiveStatus: row.effectiveStatus,
		decision: row.decision.id === null ? null : decisionOutput(row.decision),
		workItem: row.workItem,
		admissionSpecification,
	};
}

/**
 * A decision on a held Home delegation (`kernelRuntime.homeDelegationReview`)
 * is carried out here: approve admits the held Work Item and dispatches;
 * reject hands the run back to the operator. Fail-soft: the Work decision is
 * already durable, and a run left parked still shows the operator card.
 */
export async function carryOutHomeDelegationDecision(
	context: BaseContext,
	input: {
		orgId: string;
		proposal: ApprovalProposalRow;
		decision: ApprovalDecisionRow;
		deciderTediId: string;
	},
): Promise<void> {
	try {
		const workItem = await getWorkItemById(
			context.db,
			input.proposal.workItemId,
			input.orgId,
		);
		const metadata = workItem?.metadata as Record<string, unknown> | undefined;
		const { HOME_DELEGATION_REVIEW_SOURCE } =
			await import("./kernel/delegation-approver");
		if (
			!workItem ||
			metadata?.source !== HOME_DELEGATION_REVIEW_SOURCE ||
			typeof metadata.homeRunId !== "string"
		)
			return;
		const { settleHomeDelegationAgentDecision } =
			await import("./kernel-runtime/delegation-agent-decision");
		await settleHomeDelegationAgentDecision(context, {
			organizationId: input.orgId,
			proposalId: input.proposal.id,
			workItemId: workItem.id,
			homeRunId: metadata.homeRunId,
			decision: input.decision.decision,
			deciderTediId: input.deciderTediId,
			rationale: input.decision.rationale,
			decidedAt: input.decision.decidedAt,
		});
	} catch (error) {
		console.error(
			"[work-approval] Home delegation decision could not be carried out",
			{ exception: safeExceptionTopology(error) },
		);
	}
}
