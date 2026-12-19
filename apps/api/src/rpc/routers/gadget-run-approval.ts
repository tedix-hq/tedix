import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { cancelPendingApprovalRequest } from "@tedix/db/queries/owner-tool-approvals/pending";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../orpc";

export const APPROVAL_WORKFLOW_UNAVAILABLE =
	"The app run could not start because the approval workflow is unavailable.";

/**
 * Park the run with a human approval card. The approval Workflow owns the
 * continuation: it rechecks policy and budget, claims the receipt, and resumes
 * execution after the resolver records the decision.
 */
export async function parkGadgetApproval(
	context: BaseContext,
	params: {
		executionId: string;
		orgId: string;
		tediId: string;
		gadgetId: string;
		gadgetName: string;
		skillSlug: string;
	},
): Promise<{ approvalRequestId: string; workflowId: string } | null> {
	const workflow = context.env.APPROVAL_WORKFLOW;
	if (!workflow) return null;

	const id = crypto.randomUUID();
	const now = new Date();
	const ttlHours = 72;
	const workflowId = `approval-${id}`;
	await createApprovalRequest(context.db, {
		id,
		tediId: params.tediId,
		orgId: params.orgId,
		actionType: "os_gadget_execution",
		description: `Gadget "${params.gadgetName}" requests dispatch of skill ${params.skillSlug} (execution ${params.executionId})`,
		payload: {
			executionId: params.executionId,
			gadgetId: params.gadgetId,
			skillSlug: params.skillSlug,
		},
		createdAt: now.toISOString(),
		expiresAt: new Date(
			now.getTime() + ttlHours * 60 * 60 * 1000,
		).toISOString(),
		workflowId,
	});
	try {
		await workflow.create({
			id: workflowId,
			params: {
				approvalRequestId: id,
				tediId: params.tediId,
				orgId: params.orgId,
				ttlHours,
			},
		});
	} catch (error) {
		console.error("Failed to start gadget approval workflow", {
			exception: safeExceptionTopology(error),
		});
		await cancelPendingApprovalRequest(context.db, {
			id,
			organizationId: params.orgId,
			resolution: APPROVAL_WORKFLOW_UNAVAILABLE,
		});
		return null;
	}
	return { approvalRequestId: id, workflowId };
}

export async function cancelDuplicateGadgetApproval(
	context: BaseContext,
	orgId: string,
	parked: { approvalRequestId: string; workflowId: string },
): Promise<void> {
	await cancelPendingApprovalRequest(context.db, {
		id: parked.approvalRequestId,
		organizationId: orgId,
		resolution: "A concurrent app run already recorded the receipt.",
	});
	try {
		const workflow = await context.env.APPROVAL_WORKFLOW?.get(
			parked.workflowId,
		);
		await workflow?.terminate();
	} catch (error) {
		console.error("Failed to terminate duplicate gadget approval workflow", {
			exception: safeExceptionTopology(error),
		});
	}
}
