import {
	operationAllowed,
	type OsCollaboratorRole,
	type OsWorkspaceOperation,
} from "@tedix/api-contract/schemas/os-collaborators";
import type {
	PermissionGraph,
	RoleMap,
} from "@tedix/api-contract/utils/os-collaborator-graph";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	getOsWorkspaceForCollaboration,
	type OsWorkspacePermissionRows,
} from "@tedix/db/queries/os-collaborators/permission-graph";
import { listOsWorkspaceOrganizationMemberRoles } from "@tedix/db/queries/os-collaborators/people";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";

export const ACCESS_DENIED = "You don't have access to this workspace";

export function db(context: BaseContext): DbQueryClient {
	return coreQueryDb(context.env);
}

export type WorkspaceCollaboratorContext = Pick<
	BaseContext,
	"db" | "authType" | "organizationId" | "tediId"
> & {
	user?: { sub?: string };
};

/** People and authenticated tedis act under their own principal id. */
export function requireCollaboratorIdentity(
	context: Omit<WorkspaceCollaboratorContext, "db">,
): string {
	if (context.authType === "user" && context.user?.sub) return context.user.sub;
	if (
		(context.authType === "tedi" || context.authType === "service-binding") &&
		context.tediId &&
		context.organizationId
	)
		return context.tediId;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Sharing needs a signed-in Tedix participant",
	);
}

export type WorkspaceAccess = {
	workspace: OsWorkspaceRow;
	callerId: string;
	rows: OsWorkspacePermissionRows;
	graph: PermissionGraph;
	roles: RoleMap;
	role: OsCollaboratorRole | null;
	isRoot: boolean;
	/** The workspace owner, or an owner or admin of its organization. */
	canAdminister: boolean;
};

export async function findWorkspace(
	database: DbQueryClient,
	workspaceId: string,
): Promise<OsWorkspaceRow> {
	const workspace = await getOsWorkspaceForCollaboration(database, {
		workspaceId,
	});
	if (!workspace || workspace.status !== "active")
		throw createError(ErrorCodes.NOT_FOUND, "Workspace not found");
	return workspace;
}

/**
 * Which of these people open the workspace itself, whatever any file's link
 * says: its owner and its collaborators, and for an organization workspace
 * its active members.
 */
export async function listWorkspaceAccessHolders(
	database: DbQueryClient,
	workspace: OsWorkspaceRow,
	userIds: readonly string[],
): Promise<Set<string>> {
	const [first] = userIds;
	if (first === undefined) return new Set();
	const access = await loadWorkspaceAccess(database, workspace, first, "user", {
		collaborators: false,
	});
	const holders = new Set(userIds.filter((id) => access.roles.has(id)));
	if (workspace.visibility === "private") return holders;
	const members = await listOsWorkspaceOrganizationMemberRoles(database, {
		organizationId: workspace.organizationId,
		userIds,
	});
	for (const member of members)
		if (["owner", "admin", "member", "viewer"].includes(member.role))
			holders.add(member.userId);
	return holders;
}

/**
 * Load the caller's access and require an operation. A caller with no role
 * learns nothing about the workspace; a caller with a role but not this
 * operation gets FORBIDDEN for the operation only.
 */
export async function requireWorkspaceCollaboratorAccess(
	context: WorkspaceCollaboratorContext,
	workspaceId: string,
	operation: OsWorkspaceOperation,
	options?: { collaborators?: boolean },
): Promise<WorkspaceAccess> {
	const callerId = requireCollaboratorIdentity(context);
	const database = context.db;
	const access = await loadWorkspaceAccess(
		database,
		await findWorkspace(database, workspaceId),
		callerId,
		context.authType === "user" ? "user" : "tedi",
		options,
	);
	if (
		context.authType !== "user" &&
		access.workspace.organizationId !== context.organizationId
	)
		throw createError(ErrorCodes.FORBIDDEN, ACCESS_DENIED);
	if (!access.role) throw createError(ErrorCodes.FORBIDDEN, ACCESS_DENIED);
	if (!operationAllowed(access.role, operation))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Your role in this workspace doesn't allow that",
		);
	return access;
}

/**
 * True when `userId` is a `build` collaborator of a private workspace. The
 * organization-scoped workspace routes use this to let build collaborators
 * in; `use` collaborators only ever reach the workspace through `open`.
 */
export async function isOsWorkspaceBuildCollaborator(
	context: BaseContext,
	workspace: OsWorkspaceRow,
	userId: string,
): Promise<boolean> {
	try {
		const access = await loadWorkspaceAccess(
			db(context),
			workspace,
			userId,
			"user",
			{ collaborators: false },
		);
		return !access.isRoot && access.role === "build";
	} catch (error) {
		// Fail closed: this runs only on the path that would otherwise deny.
		console.warn("os_collaborator_access_check_failed", {
			workspaceId: workspace.id,
			exception: safeExceptionTopology(error),
		});
		return false;
	}
}
