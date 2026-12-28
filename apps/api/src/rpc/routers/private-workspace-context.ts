import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { coreDb } from "@tedix/db/core-store/scope";
import { createContext } from "../context";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
export async function privateWorkspaceContext(
	env: CloudflareEnv,
	request: {
		organizationId: string;
		workspaceId: string;
		senderSubject: string;
	},
	waitUntil: NonNullable<BaseContext["waitUntil"]>,
) {
	const { organizationId, senderSubject } = request;
	const db = coreDb(env);
	const [workspace, permissions, member] = await Promise.all([
		getOsWorkspace(db, request),
		loadOsWorkspacePermissionRows(db, { ...request, collaborators: false }),
		getMemberByUserId(db, organizationId, senderSubject),
	]);
	if (
		workspace?.status !== "active" ||
		!workspaceOnlyOpenableBy({
			userId: senderSubject,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
		}) ||
		member?.status !== "active" ||
		member.kind !== "human" ||
		!member.userId ||
		!member.descopeUserId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"This action is available only in your own private workspace.",
		);

	const userId = member.userId;
	const context: BaseContext = {
		...createContext(
			new Request("https://workspace.internal/work-inbox"),
			env,
			waitUntil,
		),
		db,
		organizationId,
		authType: "user",
		user: { sub: member.descopeUserId } as NonNullable<BaseContext["user"]>,
		userId,
		userRole: member.role,
		userPermissionOverrides: member.customPermissions ?? [],
		organizationMembership: { ...member, subject: member.descopeUserId },
	};
	return { context, userId, db, organizationId };
}
