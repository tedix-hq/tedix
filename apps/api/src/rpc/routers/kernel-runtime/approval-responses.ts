import { usesOrganizationStore } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlanAssignmentApprovalResult } from "@tedix/api-contract/schemas/kernel-runtime";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { approverEditedPayload } from "../../../services/approval-edits";
import {
	isPilotTediApprovalProposal,
	pilotTediApprovalProposals,
} from "../../../services/organization-interactions";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { assertOsApprovalAuthorization } from "../../orpc-authorization";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { settleHomeToolWriteApproval } from "../kernel/write-approval-settlement";
import {
	approvalAuditActorType,
	resolveApprovalPrincipal,
} from "../tedi-approval-decision";
import { assertKernelApprovalStillPending } from "./run-reads-streams";
import { resolveKernelWorkstationAttachWorkOrder } from "./workstation-attach";
import { homeWorkstationAttachPayload } from "../kernel/workstation-attach";

/**
 * Resolve a parked `home_tool_write` approval card from the Home-shaped
 * surface (respondApproval): the caller supplied a homeRunId and the approval
 * row was located via `run.metadata.approvalRequestId`. Routes through THE
 * SAME canonical resolution path as `tediApprovals.resolve` — the
 * `resolveApprovalRequest` pending→resolved conditional update is the
 * exactly-once latch and `settleHomeToolWriteApproval` executes (approve) or
 * closes (reject) the run; neither is duplicated here.
 */
export async function respondKernelToolWriteApprovalCore(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		decision: "approve" | "reject";
		edits?: Record<string, JsonValue>;
		delegateRecommendation?: boolean;
		note?: string;
		organizationId: string;
		run: KernelRuntimeRun;
	},
): Promise<{
	run: HomeRun;
	assignments: HomePlanAssignmentApprovalResult[];
}> {
	if (context.authType === "tedi" || context.tediId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Tedis decide Home approvals through the Work approval plane, not chat replies",
		);
	}
	assertOsApprovalAuthorization(context);
	const { approval, organizationId } = input;
	if (approval.orgId !== organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Access denied to this approval request",
		);
	}
	if (approval.status !== "pending") {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${input.run.id} write-action approval is already "${approval.status}" — nothing is pending to ${input.decision}.`,
		);
	}
	assertKernelApprovalStillPending(approval);
	const usesPilotProposal =
		isPilotTediApprovalProposal(approval) &&
		usesOrganizationStore(context.env, organizationId);
	const proposal = usesPilotProposal
		? (
				await pilotTediApprovalProposals(context.env, organizationId, [
					approval,
				])
			)[0]!
		: approval;
	const status = input.decision === "approve" ? "approved" : "rejected";
	const resolvedBy = resolveApprovalPrincipal(context, approval);
	const edited = approverEditedPayload(
		context,
		proposal,
		{
			status,
			edits: input.edits,
			delegateRecommendation: input.delegateRecommendation,
		},
		resolvedBy,
	);
	// Canonical exactly-once latch (shared with tediApprovals.resolve): the
	// conditional pending→resolved update; a concurrent resolve loses here.
	const resolved = await resolveApprovalRequest(context.db, approval.id, {
		status,
		resolvedBy,
		resolution: input.note,
		...(usesPilotProposal
			? {
					expectedProposal: {
						orgId: organizationId,
						payload: approval.payload,
					},
				}
			: {}),
		...(edited ? { payload: edited.payload } : {}),
	});
	if (!resolved) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Failed to resolve request. It may have already been resolved.",
		);
	}
	// Audit parity with tediApprovals.resolve.
	await insertAuditEvent(context.db, {
		organizationId,
		actorId: resolvedBy,
		actorType: approvalAuditActorType(context.authType),
		action: `approval.${status}`,
		resourceType: "approval_request",
		resourceId: approval.id,
		metadata: toJsonRecord({
			tediId: resolved.tediId,
			actionType: resolved.actionType,
			resolution: input.note ?? null,
			source: "kernelRuntime.respondApproval",
			...(edited ? { approverEdits: edited.changes } : {}),
			homeRunId: input.run.id,
		}),
	});
	// Canonical settle hook (shared with tediApprovals.resolve/cancel):
	// approve executes the SERVER-STORED call exactly once (approval latch +
	// conditional run claim inside the settle); reject closes the run without
	// executing.
	await settleHomeToolWriteApproval(context, {
		approval: resolved,
		status,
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

/**
 * Resolve a parked Home workstation attachment from the Home-shaped
 * surface. This mirrors the write-card path: respondApproval owns the
 * pending->resolved latch, then the existing work-order resolver links the
 * approval back to the Home run and dispatches or cancels it.
 */
export async function respondKernelWorkstationAttachApprovalCore(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		decision: "approve" | "reject";
		note?: string;
		organizationId: string;
		run: KernelRuntimeRun;
	},
): Promise<{
	run: HomeRun;
	assignments: HomePlanAssignmentApprovalResult[];
}> {
	const { approval, organizationId } = input;
	if (approval.orgId !== organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Access denied to this approval request",
		);
	}
	const payload = homeWorkstationAttachPayload(approval.payload);
	if (!payload || payload.homeRunId !== input.run.id) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Approval is not a Home workstation attachment work order for this run",
		);
	}
	if (approval.status !== "pending") {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${input.run.id} workstation attachment approval is already "${approval.status}" — nothing is pending to ${input.decision}.`,
		);
	}
	assertKernelApprovalStillPending(approval);
	const status = input.decision === "approve" ? "approved" : "rejected";
	const resolvedBy = resolveApprovalPrincipal(context, approval);
	const resolved = await resolveApprovalRequest(context.db, approval.id, {
		status,
		resolvedBy,
		resolution: input.note,
	});
	if (!resolved) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Failed to resolve request. It may have already been resolved.",
		);
	}
	await insertAuditEvent(context.db, {
		organizationId,
		actorId: resolvedBy,
		actorType: approvalAuditActorType(context.authType),
		action: `approval.${status}`,
		resourceType: "approval_request",
		resourceId: approval.id,
		metadata: {
			tediId: resolved.tediId,
			actionType: resolved.actionType,
			resolution: input.note ?? null,
			source: "kernelRuntime.respondApproval",
			homeRunId: input.run.id,
		},
	});
	const result = await resolveKernelWorkstationAttachWorkOrder(context, {
		approvalRequestId: resolved.id,
		organizationId,
		resolution: input.note,
		status,
	});
	return {
		run: result.run,
		assignments: [],
	};
}
