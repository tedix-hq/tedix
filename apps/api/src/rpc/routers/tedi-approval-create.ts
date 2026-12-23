import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import {
	createApprovalRequest,
	createApprovalRequestWithAudit,
} from "@tedix/db/queries/approvals/create";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { toJsonRecord } from "@tedix/db/utils/json";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { isSameBrowserTakeover } from "../../services/browser-takeover";
import { disposableCleanupApprover } from "../../services/disposable-cleanup-approval";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withServiceAuth } from "../service-auth";
import { signalApprovalWorkflow } from "./kernel/write-approval-settlement";
import { normalizeApprovalRequest } from "./tedi-approval-payload";
import { isWorkPlatformApproval } from "./work-items/platform-approval";
import { isWorkGmailDraftApproval } from "./work-items/gmail-draft-approval";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();

/**
 * Create an approval request (internal — called by tedi via service binding or workflow)
 */
export const createApprovalProcedure = approvalsOs.create
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const payload = toJsonRecord(input.payload);
		if (isWorkPlatformApproval(payload) || isWorkGmailDraftApproval(payload))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Exact Work calls use their dedicated approval route",
			);
		const now = new Date();
		const expiresAt = new Date(now.getTime() + input.ttlHours * 60 * 60 * 1000);
		const id = crypto.randomUUID();
		const workflowId = `approval-${id}`;

		if (input.replacesApprovalRequestId) {
			const previous = await getApprovalRequestById(
				context.db,
				input.replacesApprovalRequestId,
			);
			if (
				!previous ||
				previous.orgId !== input.orgId ||
				!isSameBrowserTakeover(previous, input)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only a takeover for the same tedi, organization and browser session can be replaced",
				);
			}
			if (previous.status === "pending") {
				const cancelled = await resolveApprovalRequest(
					context.db,
					previous.id,
					{
						status: "cancelled",
						resolvedBy: input.tediId,
						resolution: `Replaced by browser takeover ${id}`,
					},
				);
				if (!cancelled)
					throw createError(
						ErrorCodes.CONFLICT,
						"Browser takeover changed during replacement",
					);
				await signalApprovalWorkflow(context, cancelled);
			}
		}

		const cleanupApprover = await disposableCleanupApprover(context.db, input);
		const data = {
			id,
			tediId: input.tediId,
			orgId: input.orgId,
			actionType: input.actionType,
			description: input.description,
			payload,
			createdAt: now.toISOString(),
			expiresAt: expiresAt.toISOString(),
			workflowId,
		};
		const request = cleanupApprover
			? await createApprovalRequestWithAudit(
					context.db,
					{
						...data,
						automaticApproval: {
							tediId: cleanupApprover,
							reason:
								"Owning tedi approved cancellation of its low-risk disposable agent Work; no active Attempt. Evidence and expired Attempts are preserved.",
						},
					},
					{
						organizationId: input.orgId,
						actorId: cleanupApprover,
						actorType: "tedi",
						action: "approval.approved",
						resourceType: "approval_request",
						resourceId: id,
						metadata: {
							source: "disposable_work_cleanup",
							workItemId: String(input.payload.workItemId),
						},
					},
				)
			: await createApprovalRequest(context.db, data);

		// The row exists before the Workflow can read it, closing the startup race.
		try {
			await context.env.APPROVAL_WORKFLOW.create({
				id: workflowId,
				params: {
					approvalRequestId: id,
					tediId: input.tediId,
					orgId: input.orgId,
					ttlHours: input.ttlHours,
				},
			});
		} catch (error) {
			console.error("Failed to start approval workflow", {
				exception: safeExceptionTopology(error),
			});
		}

		// Emit audit event
		await insertAuditEvent(context.db, {
			organizationId: input.orgId,
			actorId: input.tediId,
			actorType: "tedi",
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId: id,
			metadata: {
				actionType: input.actionType,
				description: input.description,
				ttlHours: input.ttlHours,
			},
		});
		return normalizeApprovalRequest(request, context);
	});
