import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { dismissOwnerToolApprovalExecution } from "@tedix/db/queries/owner-tool-approvals/execution";
import { toJsonRecord } from "@tedix/db/utils/json";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { getRequestOrganizationMembership } from "../org-membership";
import { retryOwnerToolCallExecution } from "./kernel/owner-tool-settle";
import { normalizeApprovalRequest } from "./tedi-approval-payload";
import { getOrganizationId } from "./tedi-approval-decision";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

/**
 * Try an approved owner tool call once more after a platform-side failure.
 * The retry runs under the same rules as the approval itself: requester and
 * approver are re-checked, the gateway re-matches the receipt, and it runs
 * at most once more.
 */
export const retryExecutionProcedure = authedOs.retryExecution
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);
		const existing = await getApprovalRequestById(context.db, input.id);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		if (orgId && existing.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		const retriedBy = context.user?.sub;
		if (!retriedBy)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in owner or admin can try an approved call again",
			);
		const member = await getRequestOrganizationMembership(
			context,
			existing.orgId,
			retriedBy,
		);
		if (
			member?.status !== "active" ||
			!["owner", "admin"].includes(member.role)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can try an approved call again",
			);
		const outcome = await retryOwnerToolCallExecution(context, {
			approval: existing,
			retriedBy,
		});
		if (typeof outcome === "string") {
			const refusal: Record<typeof outcome, string> = {
				not_owner_tool_call:
					"Only an approved tool call that the platform runs can be tried again",
				not_failed: "This call did not fail, so there is nothing to try again",
				still_running: "This call is running now; check back in a few minutes",
				not_retryable:
					"This call was refused by its target or the target changed; request a new approval instead",
				expired:
					"This approval's window has passed, so it cannot run again; ask the agent to request a new approval",
				requester_must_retry:
					"Only the agent that asked can send this call again, under its own connection access; dismiss it here",
				outcome_unknown:
					"This call may already have reached its target before the run was cut off, so it is not run again; check the target, then dismiss it",
				dismissed: "This call was dismissed, so it does not run again",
				claim_lost:
					"This call could not be claimed for a retry: it may have expired, been consumed, or be running now",
			};
			throw createError(ErrorCodes.BAD_REQUEST, refusal[outcome]);
		}
		// The replay re-reads a gateway catalog and can outlast a client's
		// timeout. Once claimed it finishes after this response; a client that
		// waits sees "Running now" and the recorded result on its next read.
		if (context.waitUntil) context.waitUntil(outcome.run);
		else await outcome.run;
		const updated = await getApprovalRequestById(context.db, existing.id);
		return normalizeApprovalRequest(updated ?? existing, context);
	});

/**
 * Clear an approved owner call whose continuation is queued or whose last run
 * failed or was cut off. Only an active owner or admin may; the dismissal is
 * recorded on the request and in the audit log, and the call never runs again.
 */
export const dismissExecutionProcedure = authedOs.dismissExecution
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);
		const existing = await getApprovalRequestById(context.db, input.id);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		if (orgId && existing.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		const dismissedBy = context.user?.sub;
		if (!dismissedBy)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in owner or admin can dismiss an approved call",
			);
		const member = await getRequestOrganizationMembership(
			context,
			existing.orgId,
			dismissedBy,
		);
		if (
			member?.status !== "active" ||
			!["owner", "admin"].includes(member.role)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can dismiss an approved call",
			);
		const now = new Date();
		const dismissed = await dismissOwnerToolApprovalExecution(context.db, {
			id: existing.id,
			organizationId: existing.orgId,
			now: now.toISOString(),
			dismissedBy,
			staleBefore: new Date(
				now.getTime() - STALE_OWNER_TOOL_RUN_MS,
			).toISOString(),
		});
		if (!dismissed)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only an approved call whose continuation is queued or whose last run failed or was cut off can be dismissed; a running call keeps going",
			);
		await insertAuditEvent(context.db, {
			organizationId: existing.orgId,
			actorId: dismissedBy,
			actorType: "user",
			action: "approval.execution_dismissed",
			resourceType: "approval_request",
			resourceId: existing.id,
			metadata: toJsonRecord({
				tediId: existing.tediId,
				actionType: existing.actionType,
			}),
		});
		const updated = await getApprovalRequestById(context.db, existing.id);
		return normalizeApprovalRequest(updated ?? existing, context);
	});
