import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals";
import { getApprovalAnchor } from "@tedix/db/queries/owner-tool-approval-execution";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-crud";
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
	const { context, input, agent, caller, enrollment, fingerprint, now } = call;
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
					? `Enroll this runner in ${organizationName} for ${requestedFor}. After approval, run the same tedix agent start command again to finish enrollment on that machine.`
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
				fingerprint,
				...(input.requestingAgent
					? {
							requestingAgent: input.requestingAgent,
							requestingAttemptId,
							requestingWorkVersion,
							requestingWorkScopeDigest,
							approverUserId,
						}
					: {}),
				...(workItemId ? { workItemId } : {}),
			},
			createdAt: now,
			expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
		},
		{
			organizationId: input.organizationId,
			actorId:
				input.requestingAgent?.principalId ??
				input.userId ??
				workspaceTediId ??
				`workspace-agent:${input.target.conversationId}`,
			actorType: input.requestingAgent
				? "external_agent"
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
				...(egress ? { sensitiveDataEgress: egress } : {}),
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
