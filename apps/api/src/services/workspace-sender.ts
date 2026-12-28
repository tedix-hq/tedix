import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { createContext } from "../rpc/context";

/**
 * A request context for the person who sent a workspace chat turn. The store
 * asserts who sent it; this checks they are still an active person member, so
 * the author procedures called with it enforce their current access.
 */
export async function workspaceSenderContext(
	env: CloudflareEnv,
	request: {
		organizationId: string;
		workspaceId: string;
		userId: string;
		turnId: string;
	},
	path: string,
) {
	const context = createContext(
		new Request(`https://api.internal/${path}`),
		env,
	);
	const [member, workspace] = await Promise.all([
		getMemberByUserId(context.db, request.organizationId, request.userId),
		getOsWorkspace(context.db, request),
	]);
	if (
		member?.status !== "active" ||
		member.kind === "external_agent" ||
		member.kind === "browser_agent"
	)
		throw new Error("An active person must send the turn for this");
	if (!workspace || workspace.status !== "active")
		throw new Error("Workspace not found");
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
	return { context, workspace, member };
}
