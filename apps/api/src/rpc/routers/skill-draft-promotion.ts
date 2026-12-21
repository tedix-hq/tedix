/** Skill draft promotion requests and approval settlement. */

import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { ensureSkillDraftPromotionApprovalRequest } from "@tedix/db/queries/approvals/create";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { listSkillRunsForSkill } from "@tedix/db/queries/skill-runs/list";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import {
	SKILL_DRAFT_PROMOTION_ACTION,
	SKILL_DRAFT_PROMOTION_MIN_RUNS,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import { deterministicUuid } from "../../services/provisional-outcome-promotion";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { authedSkills, skillProposalApplyAuthority } from "./cognitive-shared";
import { updateSkillEntryGated } from "./skill-governance-checks";

const FLOW_EPHEMERAL_TAG = "flow-ephemeral";
/** Longest window the approval workflow allows (7 days). */
const SKILL_DRAFT_PROMOTION_TTL_HOURS = 168;
/** Completed runs stored on the request as evidence. */
const SKILL_DRAFT_PROMOTION_EVIDENCE_RUNS = 20;

function skillDraftPromotionResult(
	request: TediApprovalRequest,
	created: boolean,
) {
	const runIds = Array.isArray(request.payload.completedRunIds)
		? request.payload.completedRunIds.filter(
				(id): id is string => typeof id === "string",
			)
		: [];
	return {
		approvalRequestId: request.id,
		skillId: String(request.payload.skillId),
		status: request.status,
		created,
		completedRuns: runIds.length,
		runIds,
		expiresAt: request.expiresAt,
	};
}

/**
 * Ask organization owners to keep a flow-ephemeral draft as a skill. Only
 * completed runs count; the request id is derived from the skill, so a
 * repeat call returns the request that is already open.
 */
export const skillsRequestDraftPromotion = authedSkills.requestDraftPromotion
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const skill = await getSkillEntry(context.db, input.skillId, orgId);
		if (!skill) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		if (context.tediId && skill.tediId && skill.tediId !== context.tediId)
			throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		if (!skill.tags?.includes(FLOW_EPHEMERAL_TAG))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a flow draft (a skill tagged flow-ephemeral) can ask to be kept",
			);
		const approvalRequestId = await deterministicUuid(
			`skill-draft-promotion:v1:${orgId}:${skill.id}`,
		);
		const existing = await getApprovalRequestById(
			context.db,
			approvalRequestId,
		);
		if (existing?.orgId === orgId)
			return skillDraftPromotionResult(existing, false);
		if (skill.lifecycleState !== "draft")
			throw createError(
				ErrorCodes.CONFLICT,
				`This flow is already ${skill.lifecycleState ?? "unknown"}; only a draft can ask to be kept`,
			);
		const completed = await listSkillRunsForSkill(
			context.db,
			orgId,
			skill.id,
			context.env.ENVIRONMENT,
			{
				status: "completed",
				metadataOnly: true,
				limit: SKILL_DRAFT_PROMOTION_EVIDENCE_RUNS,
			},
		);
		if (completed.length < SKILL_DRAFT_PROMOTION_MIN_RUNS)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`This flow has completed ${completed.length} of the ${SKILL_DRAFT_PROMOTION_MIN_RUNS} runs needed before owners can be asked to keep it`,
			);
		const tediId = context.tediId ?? input.tediId ?? completed[0]!.tediId;
		const now = new Date();
		const workflowId = `approval-${approvalRequestId}`;
		const ensured = await ensureSkillDraftPromotionApprovalRequest(context.db, {
			id: approvalRequestId,
			tediId,
			orgId,
			skillId: skill.id,
			skillRevision: skill.revision,
			completedRunIds: completed.map((run) => run.id),
			reason: input.reason ?? null,
			description: `Keep the flow draft "${skill.title}" as a skill: it completed ${completed.length} runs. Approving makes it active so it stops auto-archiving.`,
			createdAt: now.toISOString(),
			expiresAt: new Date(
				now.getTime() + SKILL_DRAFT_PROMOTION_TTL_HOURS * 60 * 60 * 1000,
			).toISOString(),
			workflowId,
		});
		if (ensured.created) {
			try {
				await context.env.APPROVAL_WORKFLOW.create({
					id: workflowId,
					params: {
						approvalRequestId,
						tediId,
						orgId,
						ttlHours: SKILL_DRAFT_PROMOTION_TTL_HOURS,
					},
				});
			} catch (error) {
				console.error("Failed to start approval workflow", {
					exception: safeExceptionTopology(error),
				});
			}
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId: tediId,
				actorType: "tedi",
				action: "approval.requested",
				resourceType: "approval_request",
				resourceId: approvalRequestId,
				metadata: {
					actionType: SKILL_DRAFT_PROMOTION_ACTION,
					skillId: skill.id,
					completedRuns: completed.length,
				},
			});
		}
		return skillDraftPromotionResult(ensured.request, ensured.created);
	});

/**
 * An owner approved keeping a flow draft: make it active so the draft sweep
 * no longer archives it. A skill that is gone or no longer a draft is left
 * as it is, so replaying an applied approval changes nothing.
 */
export async function settleApprovedSkillDraftPromotion(
	context: BaseContext,
	approval: TediApprovalRequest,
	resolvedBy: string,
): Promise<void> {
	if (
		approval.status !== "approved" ||
		approval.actionType !== SKILL_DRAFT_PROMOTION_ACTION ||
		typeof approval.payload.skillId !== "string"
	)
		return;
	const skill = await getSkillEntry(
		context.db,
		approval.payload.skillId,
		approval.orgId,
	);
	if (!skill || skill.lifecycleState !== "draft") return;
	await updateSkillEntryGated(
		context,
		skill.id,
		{
			lifecycleState: "active",
			revisionReasoning: `Kept as a skill: approval ${approval.id} by ${resolvedBy}.`,
		},
		{
			force: true,
			forceAuthority: skillProposalApplyAuthority(
				context,
				skill,
				"skill_draft_promotion",
			),
			organizationId: approval.orgId,
		},
	);
}
