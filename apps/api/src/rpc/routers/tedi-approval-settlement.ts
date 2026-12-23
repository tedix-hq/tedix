import type { ApprovalFieldChange } from "@tedix/api-contract/schemas/approval-edits";
import { SKILL_DRAFT_PROMOTION_ACTION } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import { runtimeApprovalAuditAction } from "@tedix/api-contract/utils/runtime-approval-authority";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import {
	type AuditActorType,
	insertAuditEvent,
} from "@tedix/db/queries/audit/write";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { publishMcpListChangedEventsSoon } from "../../lib/mcp-cache-invalidation";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import {
	observedLearningActor,
	recordObservedLearningInteraction,
} from "../../services/learning-interaction-recorder";
import { startIncrementalLessons } from "../../services/lesson-incremental-dispatch";
import { executeApprovedProvisionalPromotion } from "../../services/provisional-outcome-promotion";
import type { BaseContext } from "../orpc";
import {
	settleHomeToolWriteApproval,
	signalApprovalWorkflow,
} from "./kernel/write-approval-settlement";
import { settleApprovedSkillDraftPromotion } from "./skill-draft-promotion";

/** Returns false if an approved promotion could not be applied. */
export async function settleApprovedPromotion(
	context: BaseContext,
	approval: TediApprovalRequest,
	actorId: string,
): Promise<boolean> {
	if (approval.actionType === SKILL_DRAFT_PROMOTION_ACTION) {
		try {
			await settleApprovedSkillDraftPromotion(context, approval, actorId);
		} catch (error) {
			console.error("Failed to keep approved flow draft", {
				exception: safeExceptionTopology(error),
			});
			return false;
		}
	}
	if (approval.actionType === "provisional_outcome_promotion") {
		try {
			const promotion = await executeApprovedProvisionalPromotion(context.db, {
				approval,
				actorId,
			});
			if (!promotion) return false;
			if (!promotion.replayed) {
				await insertAuditEvent(context.db, {
					organizationId: approval.orgId,
					actorId,
					actorType: "user",
					action: "provisional_outcome.promoted",
					resourceType: "provisional_outcome",
					resourceId: promotion.outcome.id,
					metadata: {
						approvalRequestId: approval.id,
						executionReceiptId: promotion.receiptId,
					},
				});
			}
		} catch (error) {
			console.error("Failed to settle provisional promotion", {
				exception: safeExceptionTopology(error),
			});
			return false;
		}
	}
	return true;
}

/** Run the effects of a single decision after the pending row is resolved. */
export async function settleResolvedApproval(
	context: BaseContext,
	approval: TediApprovalRequest,
	{
		organizationId,
		actorId,
		actorType,
		status,
		resolution,
		delegatedRecommendation,
		approverEdits,
	}: {
		organizationId: string;
		actorId: string;
		actorType: AuditActorType;
		status: "approved" | "rejected";
		resolution?: string;
		delegatedRecommendation: boolean;
		approverEdits?: ApprovalFieldChange[];
	},
): Promise<void> {
	await insertAuditEvent(context.db, {
		organizationId,
		actorId,
		actorType,
		action: runtimeApprovalAuditAction({ status }),
		resourceType: "approval_request",
		resourceId: approval.id,
		metadata: toJsonRecord({
			tediId: approval.tediId,
			actionType: approval.actionType,
			resolution,
			delegatedRecommendation,
			...(approverEdits ? { approverEdits } : {}),
		}),
	});
	await signalApprovalWorkflow(context, approval);
	if (
		status === "approved" &&
		approval.actionType === "mcp.tool_catalog_change" &&
		typeof approval.payload.appId === "string"
	) {
		const app = await getAppByIdForOrganization(
			context.db,
			approval.payload.appId,
			approval.orgId,
		);
		if (app)
			publishMcpListChangedEventsSoon(
				context.waitUntil,
				context.env,
				{ apps: [app], organizationId: approval.orgId },
				[
					"notifications/tools/list_changed",
					"notifications/resources/list_changed",
				],
			);
	}

	// Execute the stored Home call only after approval wins the pending-row
	// update. A rejection closes the Home run; execution failures land on it.
	await settleHomeToolWriteApproval(context, { approval, status });
	if (status === "approved")
		await settleApprovedPromotion(context, approval, actorId);

	await recordObservedLearningInteraction(context, {
		organizationId,
		clientEventId: `approval:${approval.id}:${status}`,
		signalClass: "governance",
		eventKind: status === "approved" ? "accepted" : "rejected",
		surface: "tedi-approvals",
		tediId: approval.tediId,
		issueKey: `approval:${approval.actionType}`,
		targetType: "approval_request",
		targetId: approval.id,
		runId: approval.workflowId ?? undefined,
		metadata: {
			actionType: approval.actionType,
			status,
			hadResolution: Boolean(resolution),
			feedbackText: resolution ?? null,
			...(approverEdits
				? { editedFields: approverEdits.map((change) => change.field) }
				: {}),
		},
	});

	const actor = observedLearningActor(context);
	if (actor.actorType === "user" && actor.actorId)
		await startIncrementalLessons(context.env, approval.orgId, actor.actorId);
}
