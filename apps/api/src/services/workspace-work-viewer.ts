import { verifyWorkspaceViewerToken } from "@tedix/auth/workspace-viewer-token";
import type { BaseContext } from "../rpc/context";
import { getRequestOrganizationMembership } from "../rpc/org-membership";

/** The runtime's signed proof of who sent the message, with their current membership. */
export async function verifiedWorkspaceViewer(
	context: BaseContext,
	orgId: string,
	token: string,
) {
	if (
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.authType !== "service-binding" ||
		!context.tediId
	)
		return undefined;
	const viewer = await verifyWorkspaceViewerToken(
		context.env.SECRETS_MASTER_KEY,
		token,
	).catch(() => undefined);
	if (viewer?.organizationId !== orgId || viewer.tediId !== context.tediId)
		return undefined;
	const member = await getRequestOrganizationMembership(
		context,
		orgId,
		viewer.viewerSubject,
	);
	return member?.status === "active" && member.userId
		? { viewer, member }
		: undefined;
}

/** Resolve the current member who sent the message. */
export async function workspaceWorkViewer(
	context: BaseContext,
	orgId: string,
	token: string,
) {
	return (await verifiedWorkspaceViewer(context, orgId, token))?.member;
}
