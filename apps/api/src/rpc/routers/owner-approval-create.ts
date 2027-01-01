import { ownerToolCallDelegationRule } from "@tedix/api-contract/utils/delegated-approvals";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { independentApprovalActor } from "@tedix/db/queries/work-items/approval-actors";
import { preferredApprovalDelegate } from "@tedix/db/queries/work-items/approval-delegates";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getApprovalAnchor } from "@tedix/db/queries/owner-tool-approvals/lookup";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { createError, ErrorCodes } from "../orpc";
import type { BaseContext } from "../orpc";
import type {
	OwnerApprovalCall,
	OwnerApprovalResponse,
} from "./owner-approval-types";
import { ownerToolApprovalTitle } from "./owner-tool-call-identity";

/** The skill a gateway skill start names, read only inside the gateway organization. */
export async function skillForStart(
	context: BaseContext,
	organizationId: string,
	args: Record<string, unknown>,
) {
	if (typeof args.skillId === "string" && args.skillId)
		return getSkillEntry(context.db, args.skillId, organizationId);
	if (typeof args.slug === "string" && args.slug)
		return getSkillEntryBySlug(context.db, organizationId, args.slug);
	return undefined;
}

function isSkillStart(target: Record<string, unknown>): boolean {
	return target.transport === "rpc" && target.endpoint === "skills/runWorkflow";
}

/** Approval creation: park the call on a new card, then answer with its link. */
export async function createOwnerApprovalRequest(
	call: OwnerApprovalCall,
): Promise<OwnerApprovalResponse> {
	const { context, input, agent, tedi, caller, enrollment, fingerprint, now } =
		call;
	const {
		workItemId,
		requestingAttemptId,
		requestingWorkVersion,
		requestingWorkScopeDigest,
		approverUserId,
	} = agent;
	const { egress, requester, organization } = caller;
	// Never park a skill start that the API would refuse after approval.
	const skill = isSkillStart(input.target)
		? await skillForStart(context, input.organizationId, input.args)
		: undefined;
	if (isSkillStart(input.target) && !skill)
		throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
	const title = ownerToolApprovalTitle(input.toolId, skill?.title, input.args);
	const app = input.appSlug.replace(/[-_]+/g, " ");
	const organizationName = organization.name || organization.slug;
	const workspaceRead = context.workspaceConnectionRead;
	const workspaceReadActor = workspaceRead?.actor;
	const workspaceTediId =
		workspaceReadActor?.kind === "tedi" ? workspaceReadActor.tediId : undefined;
	// People read this in the approval; name the tedi, never show its id.
	const workspaceTedi = workspaceTediId
		? await getTediByIdForOrganization(
				context.db,
				workspaceTediId,
				input.organizationId,
			)
		: undefined;
	const requestedFor = workspaceTediId
		? workspaceTedi?.displayName || workspaceTedi?.name || "a tedi"
		: workspaceReadActor?.kind === "schedule"
			? "a scheduled workspace read"
			: tedi
				? `${tedi.name}, asked by ${requester?.name || "an organization member"} in a workspace chat`
				: requester?.name || "the requesting organization member";
	// The anchor supplies the existing approval queue's FK, never tedi authority.
	const anchor = await getApprovalAnchor(
		context.db,
		input.organizationId,
		approverUserId,
	);
	if (!anchor)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Organization has no approval anchor",
		);
	const agentCall = input.requestingAgent
		? {
				requestingAgent: input.requestingAgent,
				requestingAttemptId,
				requestingWorkVersion,
				requestingWorkScopeDigest,
				approverUserId,
				...(input.declaredClass ? { declaredClass: input.declaredClass } : {}),
			}
		: undefined;
	const delegationRule = agentCall
		? await recordDelegationRule(context, input, agentCall)
		: undefined;
	const id = crypto.randomUUID();
	await createApprovalRequestWithAudit(
		context.db,
		{
			id,
			orgId: input.organizationId,
			tediId: anchor.id,
			actionType: "mcp.tool_call",
			description: egress
				? `Fetch ${egress.url} once for this turn. This run read sensitive data at ${egress.latchedAt}. The sensitive-data lock stays on; other egress remains blocked.`
				: enrollment
					? `Let an app on ${requestedFor}’s computer do work assigned in ${organizationName}. If you started setup in the Tedix app, it continues there after approval. If you used a terminal, run the same tedix agent start command again.`
					: `${title}. In ${app} for ${requestedFor} (${organizationName}). ${input.target.requiredRole === "owner" ? "Only an owner can run this tool. " : input.target.requiredRole === "admin_or_owner" ? "Only an owner or admin can run this tool. " : ""}Nothing has run yet; approving runs this exact call once.`,
			payload: {
				kind: "mcp_tool_call",
				...(input.userId
					? { initiatedByUserId: input.userId }
					: { workspaceReadActor: workspaceRead!.actor }),
				appSlug: input.appSlug,
				toolId: input.toolId,
				target: input.target,
				args: input.args,
				...(input.draftPreview ? { draftPreview: true } : {}),
				fingerprint,
				...agentCall,
				...(tedi
					? {
							initiatedByTediId: tedi.tediId,
							requestingTedi: {
								tediId: tedi.tediId,
								scopes: tedi.scopes,
								workspaceId: tedi.workspaceId,
								conversationId: tedi.conversationId,
							},
						}
					: {}),
				...(delegationRule ? { delegationRule } : {}),
				...(workItemId ? { workItemId } : {}),
			},
			createdAt: now,
			expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
		},
		{
			organizationId: input.organizationId,
			actorId:
				input.requestingAgent?.principalId ??
				tedi?.tediId ??
				input.userId ??
				workspaceTediId ??
				`workspace-agent:${input.target.conversationId}`,
			actorType: input.requestingAgent
				? "external_agent"
				: tedi
					? "tedi"
					: input.userId
						? "user"
						: workspaceTediId
							? "tedi"
							: "service",
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId: id,
			metadata: {
				source: "mcp.gateway",
				appSlug: input.appSlug,
				toolId: input.toolId,
				...(tedi ? { requestedByUserId: input.userId } : {}),
				...(egress ? { sensitiveDataEgress: egress } : {}),
				...(delegationRule ? { delegationRule } : {}),
			},
		},
	);
	return {
		approved: false,
		approvalRequestId: id,
		status: "pending",
		url: call.approvalUrl(id),
	};
}

/**
 * Why this agent call goes to its owner or may go to their standing delegate.
 * Shown in the inbox; the decision re-reads policy and the call itself.
 */
async function recordDelegationRule(
	context: BaseContext,
	input: OwnerApprovalCall["input"],
	agentCall: Record<string, unknown>,
) {
	const rule = ownerToolCallDelegationRule(
		{
			kind: "mcp_tool_call",
			toolId: input.toolId,
			target: input.target,
			args: input.args,
			...agentCall,
		},
		input.organizationId,
	);
	const ownerSubject = agentCall.approverUserId;
	const requester = input.requestingAgent;
	if (!rule.eligible || typeof ownerSubject !== "string" || !requester)
		return rule;
	const ownerId = (
		await getMemberByUserId(context.db, input.organizationId, ownerSubject)
	)?.userId;
	const delegate =
		ownerId &&
		(await preferredApprovalDelegate(
			context.db,
			input.organizationId,
			ownerId,
			{ type: "external_agent", id: requester.principalId },
		));
	const independent =
		ownerId &&
		delegate &&
		(await independentApprovalActor(
			context.db,
			input.organizationId,
			{ type: "user", id: ownerId },
			{ type: delegate.actorType, id: delegate.actorId },
		));
	return independent && delegate
		? {
				...rule,
				source: `${rule.source} and organization delegated approvals`,
				reason: `${delegate.actorName} may decide this for the owner: the tool is declared a bounded write inside this organization.`,
				delegate: {
					actorType: delegate.actorType,
					actorId: delegate.actorId,
					actorName: delegate.actorName,
				},
			}
		: {
				eligible: false,
				rule: "no_standing_delegation",
				source: "organization delegated approvals",
				reason:
					"The owner has no verified independent delegate for reversible internal calls, so the owner decides.",
			};
}
