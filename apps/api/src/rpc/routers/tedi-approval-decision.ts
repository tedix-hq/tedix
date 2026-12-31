import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { resolveRuntimeApprovalTimeout } from "@tedix/api-contract/utils/runtime-approval-authority";
import type { AuditActorType } from "@tedix/db/queries/audit/write";
import type { TediApprovalRequest as DbApprovalRequest } from "@tedix/db/schema/approvals";
import { assertOsApprovalAuthorization } from "../orpc-authorization";
import { assertHomeMachineWriteOwner } from "../../services/home-machine-write";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { isSkillToolCallApproval } from "./skill-tool-run";
import {
	isWorkPlatformApproval,
	requirePlatformApprovalHuman,
} from "./work-items/platform-approval";
import {
	isWorkGmailDraftApproval,
	requireWorkGmailDraftReviewer,
} from "./work-items/gmail-draft-approval";

/**
 * Get org ID from context (user auth) or return null (service binding).
 * Service binding callers verify ownership via the record's orgId instead.
 */
export function getOrganizationId(context: BaseContext): string | null {
	return context.organizationId ?? null;
}

export function assertApprovalStillPending(input: {
	status: string;
	expiresAt: string;
}): void {
	const timeout = resolveRuntimeApprovalTimeout(input);
	if (!timeout.expired) return;
	throw createError(
		ErrorCodes.CONFLICT,
		`This approval request has expired; timeout policy defaulted to deny (${timeout.reason})`,
	);
}

export async function assertApprovalReviewAuthority(
	context: BaseContext,
	request: DbApprovalRequest,
) {
	if (isWorkPlatformApproval(request.payload))
		requirePlatformApprovalHuman(context, request.orgId);
	if (isWorkGmailDraftApproval(request.payload))
		requireWorkGmailDraftReviewer(context, request);
	if (request.actionType === HOME_MACHINE_WRITE_ACTION)
		await assertHomeMachineWriteOwner(context, request);
	else assertOsApprovalAuthorization(context);
	if (
		isSkillToolCallApproval(request.payload) &&
		!(await isActiveOwnerOrAdmin(
			context,
			request.orgId,
			requireSignedInReviewer(context, request.orgId),
		))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an active organization owner or admin can decide a skill's destructive call",
		);
}

export function approvalAuditActorType(
	authType: BaseContext["authType"],
): AuditActorType {
	if (authType === "service-binding") return "service";
	if (authType === "apikey") return "api_key";
	return authType ?? "anonymous";
}

/** A signed-in person decides; no agent, tedi, key or policy stands in. */
function requireSignedInReviewer(
	context: Pick<
		BaseContext,
		| "authType"
		| "browserAgentSeat"
		| "tediId"
		| "user"
		| "ownerHostSessionId"
		| "externalAgentPrincipalId"
		| "organizationId"
	>,
	organizationId: string | undefined,
	what = "a skill's destructive call",
): string {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		!organizationId ||
		context.organizationId !== organizationId ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.browserAgentSeat
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Only a signed-in organization owner or admin can decide ${what}`,
		);
	return context.user.sub;
}

/** Resolve an approval request's deciding principal (approve or reject). */
export function resolveApprovalPrincipal(
	context: Pick<
		BaseContext,
		| "authType"
		| "apiKey"
		| "gatewayEndUserId"
		| "browserAgentSeat"
		| "tediId"
		| "user"
		| "ownerHostSessionId"
		| "externalAgentPrincipalId"
		| "organizationId"
	>,
	request: Pick<DbApprovalRequest, "payload"> &
		Partial<Pick<DbApprovalRequest, "actionType" | "tediId" | "orgId">>,
): string {
	if (isWorkPlatformApproval(request.payload))
		return `user:${requirePlatformApprovalHuman(context, request.orgId)}`;
	if (isWorkGmailDraftApproval(request.payload) && request.orgId)
		return `user:${requireWorkGmailDraftReviewer(context, { orgId: request.orgId, payload: request.payload })}`;
	if (isSkillToolCallApproval(request.payload))
		return `user:${requireSignedInReviewer(context, request.orgId)}`;
	if (request.actionType === HOME_MACHINE_WRITE_ACTION) {
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			context.browserAgentSeat ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in computer owner can decide this write",
			);
		return `user:${context.user.sub}`;
	}
	if (request.actionType === "connection.personal_read") {
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in mailbox owner may decide this read",
			);
		return `user:${context.user.sub}`;
	}
	if (
		request.payload.kind === "mcp_tool_call" &&
		request.payload.requestingAgent
	) {
		const requester = request.payload.requestingAgent as Record<
			string,
			unknown
		>;
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId ||
			context.user.sub === requester.principalId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the designated human approver may decide this agent's exact call",
			);
		return `user:${context.user.sub}`;
	}
	if (
		request.payload.kind === "mcp_tool_call" &&
		request.payload.requestingTedi
	)
		return `user:${requireSignedInReviewer(context, request.orgId, "a tedi's own call")}`;
	// A tedi never decides its own request: someone else has to. The embedded
	// chat is the one place its runtime relays a person's click, shown by the
	// host user it carries or by the confirmation it asked that person for.
	if (
		context.tediId &&
		context.tediId === request.tediId &&
		!context.gatewayEndUserId &&
		request.actionType !== "embedded_user_confirmation"
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi cannot decide its own approval request",
		);
	}
	if (
		request.payload.kind === "product_motion_rig_admission_v1" ||
		request.payload.kind === "payment_budget_override"
	) {
		if (context.authType !== "user" || context.tediId || !context.user?.sub) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This approval requires an authenticated human approver",
			);
		}
		return `user:${context.user.sub}`;
	}
	if (context.gatewayEndUserId) return `user:${context.gatewayEndUserId}`;
	if (context.authType === "tedi" && context.tediId)
		return `tedi:${context.tediId}`;
	if (context.authType === "apikey" && context.apiKey) {
		const keyId = context.apiKey.id;
		return request.actionType === "os_gadget_execution"
			? `apikey:${keyId}`
			: keyId;
	}
	return context.user?.sub ?? context.authType ?? "unknown";
}
