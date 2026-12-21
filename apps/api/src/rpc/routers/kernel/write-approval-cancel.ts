import { runtimeApprovalAuditAction } from "@tedix/api-contract/utils/runtime-approval-authority";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { listPendingApprovalRequestsForHomeRun } from "@tedix/db/queries/approval-reads";
import {
	insertAuditEvent,
	type AuditActorType,
} from "@tedix/db/queries/audit/write";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { nonNullRecord } from "./runtime-shared";
import { signalApprovalWorkflow } from "./write-approval-settlement";

/**
 * Close every still-pending approval bound to a canceled Home run
 * (`payload.homeRunId`), e.g. the workstation-attach request minted beside a
 * requires_approval run. The run is terminal, so leaving a row pending keeps
 * a dead order actionable: OS approval groups ("Approve all") would still
 * offer it and a resolve could latch a decision on a run that can never
 * dispatch. The row itself stays — cancelled, resolved, and audited — so the
 * attempt remains reviewable. Only approvals of the EXACT canceled run close;
 * a separate valid replacement run keeps its own pending approval.
 */
export async function cancelPendingHomeRunApprovals(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		actorId: string;
		actorType: AuditActorType;
		reason: string | null;
	},
): Promise<TediApprovalRequest[]> {
	const pending = await listPendingApprovalRequestsForHomeRun(context.db, {
		orgId: input.organizationId,
		homeRunId: input.homeRunId,
	});
	const closed: TediApprovalRequest[] = [];
	for (const approval of pending) {
		// The query's json_read narrows to this run; re-check the parsed payload
		// so only approvals of the exact canceled parent close.
		if (nonNullRecord(approval.payload)?.homeRunId !== input.homeRunId)
			continue;
		const cancelled = await resolveApprovalRequest(context.db, approval.id, {
			status: "cancelled",
			resolvedBy: input.actorId,
			...(input.reason ? { resolution: input.reason } : {}),
		});
		if (!cancelled) continue;
		await insertAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: input.actorId,
			actorType: input.actorType,
			action: runtimeApprovalAuditAction({ status: "cancelled" }),
			resourceType: "approval_request",
			resourceId: approval.id,
			metadata: toJsonRecord({
				tediId: cancelled.tediId,
				actionType: cancelled.actionType,
				homeRunId: input.homeRunId,
				reason: "parent_run_canceled",
			}),
		});
		await signalApprovalWorkflow(context, cancelled);
		closed.push(cancelled);
	}
	return closed;
}
