import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { runtimeApprovalAuditAction } from "@tedix/api-contract/utils/runtime-approval-authority";
import {
	expireStaleApprovals,
	resolveApprovalRequest,
} from "@tedix/db/queries/approvals";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { toJsonRecord } from "@tedix/db/utils/json";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import { auditActor } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth, withTediAuth } from "../orpc-forwarded-identity";
import { requireOrgId } from "../org-scope";
import {
	settleHomeToolWriteApproval,
	signalApprovalWorkflow,
} from "./kernel/write-approval-settlement";
import { normalizeApprovalRequest } from "./tedi-approval-payload";
import { getOrganizationId } from "./tedi-approval-decision";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);
const tediOs = approvalsOs.use(withTediAuth);

export function canCancelOwnApproval(
	contextTediId: string | undefined,
	requestTediId: string,
): boolean {
	return Boolean(contextTediId && contextTediId === requestTediId);
}

/**
 * Cancel a pending approval request (tedi withdraws its own request)
 */
export const cancelProcedure = tediOs.cancel.handler(
	async ({ input, context }) => {
		const orgId = getOrganizationId(context);

		const existing = await getApprovalRequestById(context.db, input.id);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		// Org-scope guard — mirror `resolveApprovalProcedure`. Without it any authenticated
		// tedi who learns an approval UUID from another org could cancel it,
		// closing that org's Home run before its gated write executes (cross-org DoS).
		if (orgId && existing.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		if (!canCancelOwnApproval(context.tediId, existing.tediId)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the requesting tedi can cancel this approval request",
			);
		}
		if (existing.status !== "pending") {
			throw createError(
				ErrorCodes.CONFLICT,
				`Cannot cancel request with status "${existing.status}"`,
			);
		}

		// The ownership check above proves context.tediId equals the requester.
		const cancelledBy = existing.tediId;

		const cancelled = await resolveApprovalRequest(context.db, input.id, {
			status: "cancelled",
			resolvedBy: cancelledBy,
			resolution: input.reason
				? `Cancelled: ${input.reason}`
				: "Cancelled by requester",
		});
		if (cancelled) {
			await recordObservedLearningInteraction(context, {
				organizationId: orgId ?? existing.orgId,
				clientEventId: `approval:${cancelled.id}:cancelled`,
				signalClass: "governance",
				eventKind: "undone",
				surface: "tedi-approvals",
				tediId: cancelled.tediId,
				issueKey: `approval:${cancelled.actionType}`,
				targetType: "approval_request",
				targetId: cancelled.id,
				runId: cancelled.workflowId ?? undefined,
				metadata: {
					actionType: cancelled.actionType,
					status: "cancelled",
					hadReason: Boolean(input.reason),
				},
			});
		}

		if (!cancelled) {
			throw createError(ErrorCodes.CONFLICT, "Failed to cancel request");
		}

		await insertAuditEvent(context.db, {
			organizationId: existing.orgId,
			actorId: cancelledBy,
			actorType: "tedi",
			action: runtimeApprovalAuditAction({ status: "cancelled" }),
			resourceType: "approval_request",
			resourceId: input.id,
			metadata: toJsonRecord({
				tediId: existing.tediId,
				actionType: existing.actionType,
				reason: input.reason,
			}),
		});
		await signalApprovalWorkflow(context, cancelled);

		// A cancelled "home_tool_write" approval closes the Home run without
		// executing — same non-execution path as a rejection.
		await settleHomeToolWriteApproval(context, {
			approval: cancelled,
			status: "cancelled",
		});

		return normalizeApprovalRequest(cancelled, context);
	},
);

/** An expired request was never approved; this only takes it off the list. */
export const clearExpiredProcedure = authedOs.clearExpired
	.use(AUTHZ.osApprove)
	.handler(async ({ context }) => {
		const orgId = requireOrgId(context, "clearing expired approvals");
		const { actorId, actorType } = auditActor(context);
		const cleared = await expireStaleApprovals(context.db, {
			organizationId: orgId,
			resolvedBy: actorId,
		});
		if (cleared > 0) {
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId,
				actorType,
				action: runtimeApprovalAuditAction({ status: "expired" }),
				resourceType: "approval_request",
				resourceId: orgId,
				metadata: toJsonRecord({ cleared, source: "clear_expired" }),
			});
		}
		return { cleared };
	});
