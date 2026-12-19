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

export function approvedDelegationWorkOrderFromMetadata(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): ApprovedDelegationWorkOrder | undefined {
	const directWorkOrder = isRecord(metadata.delegationWorkOrder)
		? metadata.delegationWorkOrder
		: undefined;
	const homeWorkOrder = isRecord(homeDelegation.workOrder)
		? homeDelegation.workOrder
		: undefined;
	const workOrder = directWorkOrder ?? homeWorkOrder;
	if (!workOrder || stringValue(workOrder.status) !== "approved") {
		return undefined;
	}
	return {
		status: stringValue(workOrder.status),
		objective: stringValue(workOrder.objective),
		outputContract: stringValue(workOrder.outputContract),
		sourceContent: stringValue(workOrder.sourceContent),
	};
}

export function delegationStatusFromMetadata(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): string | undefined {
	const directWorkOrder = isRecord(metadata.delegationWorkOrder)
		? metadata.delegationWorkOrder
		: undefined;
	const homeWorkOrder = isRecord(homeDelegation.workOrder)
		? homeDelegation.workOrder
		: undefined;
	return (
		stringValue(homeDelegation.resolutionStatus) ??
		stringValue(homeWorkOrder?.status) ??
		stringValue(directWorkOrder?.status)
	);
}

export function delegationWorkOrderFromMetadata(
	metadata: Record<string, unknown>,
	homeDelegation: Record<string, unknown>,
): Record<string, unknown> {
	if (isRecord(metadata.delegationWorkOrder)) {
		return metadata.delegationWorkOrder;
	}
	return isRecord(homeDelegation.workOrder) ? homeDelegation.workOrder : {};
}
