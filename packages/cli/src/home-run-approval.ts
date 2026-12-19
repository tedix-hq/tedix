import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stringValue } from "./home-payload-string";

export interface ApprovedDelegationWorkOrder {
	objective?: string;
	outputContract?: string;
	sourceContent?: string;
	status?: string;
}

/**
 * True only while an operator decision can still change this run.
 *
 * Terminal runs retain their original delegation metadata as history. A draft
 * work order cannot reopen a completed, failed, or canceled run.
 */
export function isPendingHomeApproval(summary: {
	status?: string;
	delegationMode?: string;
	childRunId?: string;
	delegationStatus?: string;
}): boolean {
	if (
		summary.status === "completed" ||
		summary.status === "failed" ||
		summary.status === "canceled"
	)
		return false;
	if (summary.status === "requires_approval") return true;
	if (summary.delegationMode !== "needs_approval" || summary.childRunId) {
		return false;
	}
	const status = summary.delegationStatus?.toLowerCase();
	return !status || status === "draft" || status === "pending";
}

/** A completed propose_tool_write run that internally declined the write. */
export function writeDeclinedFromMetadata(metadata: Record<string, unknown>): {
	writeDeclined?: { stage: string; detail?: string };
} {
	const declined = isRecord(metadata.kernelWriteProposalDeclined)
		? metadata.kernelWriteProposalDeclined
		: null;
	const stage = declined ? stringValue(declined.stage) : undefined;
	if (!stage) return {};
	const detail = declined ? stringValue(declined.detail) : undefined;
	return { writeDeclined: { stage, ...(detail ? { detail } : {}) } };
}

function selectDelegationWorkOrder(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): { workOrder?: Record<string, unknown>; status?: string } {
	const homeWorkOrder = isRecord(homeDelegation.workOrder)
		? homeDelegation.workOrder
		: undefined;
	const resolutionStatus = stringValue(homeDelegation.resolutionStatus);
	// Home records the operator's decision without replacing the direct work order.
	if (homeWorkOrder || resolutionStatus) {
		return {
			workOrder: homeWorkOrder,
			status: resolutionStatus ?? stringValue(homeWorkOrder?.status),
		};
	}
	const workOrder = isRecord(metadata.delegationWorkOrder)
		? metadata.delegationWorkOrder
		: undefined;
	return { workOrder, status: stringValue(workOrder?.status) };
}

export function approvedDelegationWorkOrderFromMetadata(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): ApprovedDelegationWorkOrder | undefined {
	const { workOrder, status } = selectDelegationWorkOrder(
		metadata,
		homeDelegation,
	);
	if (!workOrder || status !== "approved") {
		return undefined;
	}
	return {
		status,
		objective: stringValue(workOrder.objective),
		outputContract: stringValue(workOrder.outputContract),
		sourceContent: stringValue(workOrder.sourceContent),
	};
}

export function delegationStatusFromMetadata(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): string | undefined {
	return selectDelegationWorkOrder(metadata, homeDelegation).status;
}

export function delegationWorkOrderFromMetadata(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): Record<string, unknown> {
	return selectDelegationWorkOrder(metadata, homeDelegation).workOrder ?? {};
}
