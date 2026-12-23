import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { resolveRuntimeApprovalTimeout } from "@tedix/api-contract/utils/runtime-approval-authority";
import type { AuditActorType } from "@tedix/db/queries/audit/write";
import type { TediApprovalRequest as DbApprovalRequest } from "@tedix/db/schema/approvals";
import { assertOsApprovalAuthorization } from "../orpc-authorization";
import { assertHomeMachineWriteOwner } from "../../services/home-machine-write";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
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
}

export function approvalAuditActorType(
	authType: BaseContext["authType"],
): AuditActorType {
	if (authType === "service-binding") return "service";
	if (authType === "apikey") return "api_key";
	return authType ?? "anonymous";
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
