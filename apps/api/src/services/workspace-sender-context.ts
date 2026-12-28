import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { createContext } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";

/**
 * The person who sent a workspace turn, as a request context. The procedures
 * it calls still derive and enforce their own access and approval rules.
 */
export async function workspaceSenderContext(
	env: CloudflareEnv,
	request: { organizationId: string; userId: string; turnId: string },
	source: string,
) {
	const context = createContext(
		new Request(`https://api.internal/${source}`),
		env,
	);
	const member = await getMemberByUserId(
		context.db,
		request.organizationId,
		request.userId,
	);
	if (
		member?.status !== "active" ||
		member.kind === "external_agent" ||
		member.kind === "browser_agent"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An active person must send the turn",
		);
	context.organizationId = request.organizationId;
	context.authType = "user";
	context.user = {
		sub: request.userId,
		iss: "workspace-store",
		aud: "api.internal",
		iat: 0,
		exp: 0,
	};
	context.userRole = member.role;
	context.userPermissionOverrides = (member.customPermissions ?? []).filter(
		isTenantGrantablePermission,
	);
	context.workspaceAgentTurnId = request.turnId;
	return context;
}
