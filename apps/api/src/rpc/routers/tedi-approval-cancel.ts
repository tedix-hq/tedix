import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { runtimeApprovalAuditAction } from "@tedix/api-contract/utils/runtime-approval-authority";
import { expireStaleApprovals } from "@tedix/db/queries/approvals/expire";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { toJsonRecord } from "@tedix/db/utils/json";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import { approvalRequester } from "../../services/approval-withdrawal";
import { auditActor } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId } from "../org-scope";
import {
	settleHomeToolWriteApproval,
	signalApprovalWorkflow,
} from "./kernel/write-approval-settlement";
import { normalizeApprovalRequest } from "./tedi-approval-payload";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

/** Withdraw a pending approval request; only its requester can. */
export const cancelProcedure = authedOs.cancel
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the person, agent or tedi that asked for the approval can withdraw it.",
			},
			"mcp:work.write",
		),
	)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "withdrawing an approval request");

		// Another organization's request reads as missing, so its id is not confirmed.
		const existing = await getApprovalRequestById(context.db, input.id, orgId);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		const requester = await approvalRequester(context, existing);
		if (!requester) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the person or agent that asked for this approval can withdraw it",
			);
		}
		if (existing.status !== "pending") {
			throw createError(
				ErrorCodes.CONFLICT,
				`This request is no longer waiting: it is ${existing.status}`,
			);
		}

		const cancelled = await resolveApprovalRequest(context.db, existing.id, {
			status: "cancelled",
			resolvedBy: `${requester.type}:${requester.id}`,
			resolution: input.reason
				? `Withdrawn: ${input.reason}`
				: "Withdrawn by whoever asked for it",
		});
		if (cancelled) {
			await recordObservedLearningInteraction(context, {
				organizationId: orgId,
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
			throw createError(
				ErrorCodes.CONFLICT,
				"This request was answered before it could be withdrawn",
			);
		}

		await insertAuditEvent(context.db, {
			organizationId: existing.orgId,
			actorId: requester.id,
			actorType: requester.type,
			action: runtimeApprovalAuditAction({ status: "cancelled" }),
			resourceType: "approval_request",
			resourceId: existing.id,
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
	});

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
