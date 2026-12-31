import { OwnerToolRequestingTediSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { isExternalAgentEnrollment } from "@tedix/api-contract/utils/owner-tool-execution";
import { verifyWorkspaceViewerToken } from "@tedix/auth/workspace-viewer-token";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { BaseContext } from "../orpc";
import { createError, ErrorCodes } from "../orpc";
import type {
	OwnerApprovalInput,
	OwnerApprovalRecord,
	OwnerApprovalResponse,
	RequestingTedi,
} from "./owner-approval-types";

/**
 * A tedi's own call from a workspace chat. The person who sent the message
 * becomes the requester, and only the chat's signature may name them: the
 * tedi's own credential carries a machine id, never a person.
 */
export async function resolveRequestingTedi(
	context: BaseContext,
	input: OwnerApprovalInput,
): Promise<RequestingTedi | undefined> {
	const asked = input.requestingTedi;
	if (!asked) return undefined;
	if (
		input.userId ||
		input.replayUserId ||
		input.requestingAgent ||
		input.directUserCall ||
		// The chat hears the decision; the tedi never retries or polls a card.
		input.approvalRequestId ||
		input.target.sensitiveDataEgress !== undefined ||
		isExternalAgentEnrollment(input.target)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi may only request approval for its own exact call",
		);
	const viewer = await verifyWorkspaceViewerToken(
		context.env.SECRETS_MASTER_KEY,
		asked.workspaceViewer,
	).catch(() => undefined);
	const tedi =
		viewer?.organizationId === input.organizationId &&
		viewer.tediId === asked.tediId
			? await getTediByIdForOrganization(
					context.db,
					asked.tediId,
					input.organizationId,
				)
			: undefined;
	if (!viewer || !tedi)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The person who asked this tedi could not be verified",
		);
	input.userId = viewer.viewerSubject;
	return {
		tediId: tedi.id,
		name: tedi.displayName || tedi.name,
		scopes: asked.scopes,
		workspaceId: viewer.workspaceId,
		conversationId: viewer.conversationId,
	};
}

/**
 * The tedi an approved call runs as. Only the platform's own replay for the
 * stored requester gets it, so the person cannot run the tedi's call as theirs.
 */
export function approvedReplayTedi(
	input: OwnerApprovalInput,
	approval: OwnerApprovalRecord,
	stored: Record<string, unknown>,
	now: string,
): OwnerApprovalResponse["replayTedi"] {
	const tedi = OwnerToolRequestingTediSchema.safeParse(stored.requestingTedi);
	return tedi.success &&
		approval.status === "approved" &&
		approval.expiresAt > now &&
		input.replayUserId !== undefined &&
		input.replayUserId === stored.initiatedByUserId
		? tedi.data
		: undefined;
}
