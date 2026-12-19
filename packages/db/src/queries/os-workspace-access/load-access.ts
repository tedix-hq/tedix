import type { OsCollaboratorRole } from "@tedix/api-contract/schemas/os-collaborators";
import {
	computeEffectiveRoles,
	type PermissionGraph,
} from "@tedix/api-contract/utils/os-collaborator-graph";
import type { DbQueryClient } from "../../query-client";
import type { OsWorkspaceRow } from "../../schema/os-workspaces";
import { getMemberAccessByUserId } from "../member-reads";
import {
	loadOsWorkspacePermissionRows,
	type OsWorkspacePermissionRows,
} from "../os-collaborators/permission-graph";
import { listOsWorkspaceOrganizationMemberRoles } from "../os-collaborators/people";
import { ORG_ROLE, toWorkspacePermissionGraph } from "./graph";
import { readWorkspaceTedi } from "./tedi";

type WorkspaceAccess = {
	workspace: OsWorkspaceRow;
	callerId: string;
	rows: OsWorkspacePermissionRows;
	graph: PermissionGraph;
	roles: Map<string, OsCollaboratorRole>;
	role: OsCollaboratorRole | null;
	isRoot: boolean;
	canAdminister: boolean;
};

/**
 * A private workspace's owner is its only root and administrator.
 * An organization workspace's members who appear in the graph are roots at
 * their organization role. Its owners and admins are administrators.
 */
async function loadRoots(
	database: DbQueryClient,
	workspace: OsWorkspaceRow,
	rows: OsWorkspacePermissionRows,
	callerId: string,
): Promise<{
	roots: Map<string, OsCollaboratorRole>;
	administrators: Set<string>;
}> {
	if (workspace.visibility === "private") {
		const owner = workspace.ownerUserId;
		return {
			roots: new Map(owner ? [[owner, "build"] as const] : []),
			administrators: new Set(owner ? [owner] : []),
		};
	}
	const candidates = new Set<string>([callerId]);
	for (const edge of rows.edges) {
		candidates.add(edge.targetUserId);
		if (edge.sharerUserId) candidates.add(edge.sharerUserId);
	}
	for (const link of rows.links) candidates.add(link.creatorUserId);
	const members = await listOsWorkspaceOrganizationMemberRoles(database, {
		organizationId: workspace.organizationId,
		userIds: [...candidates],
	});
	return {
		roots: new Map(
			members.flatMap((member) => {
				const role = ORG_ROLE[member.role];
				return role ? [[member.userId, role] as const] : [];
			}),
		),
		administrators: new Set(
			members
				.filter((member) => member.role === "owner" || member.role === "admin")
				.map((member) => member.userId),
		),
	};
}

export async function loadWorkspaceAccess(
	database: DbQueryClient,
	workspace: OsWorkspaceRow,
	callerId: string,
	actorKind: "user" | "tedi" = "user",
	/** Role checks skip the collaborator list; roles never read it. */
	options: { collaborators?: boolean } = {},
): Promise<WorkspaceAccess> {
	const rows = await loadOsWorkspacePermissionRows(database, {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
		collaborators: options.collaborators,
	});
	const { roots, administrators } = await loadRoots(
		database,
		workspace,
		rows,
		callerId,
	);
	const tedi =
		actorKind === "tedi"
			? await readWorkspaceTedi(database, workspace.organizationId, callerId)
			: undefined;
	// A direct edge takes precedence even if its grant is no longer reachable.
	if (
		tedi?.status === "active" &&
		tedi.scope === "personal" &&
		tedi.ownerUserId &&
		!rows.edges.some((edge) => edge.targetUserId === callerId)
	) {
		const ownerRole = await loadSessionRole(
			database,
			workspace,
			tedi.ownerUserId,
		);
		if (ownerRole) roots.set(callerId, ownerRole);
	}
	const graph = toWorkspacePermissionGraph(rows, roots);
	const roles = computeEffectiveRoles(graph);
	if (actorKind === "tedi" && (!tedi || tedi.status !== "active"))
		roles.delete(callerId);
	return {
		workspace,
		callerId,
		rows,
		graph,
		roles,
		role: roles.get(callerId) ?? null,
		isRoot: actorKind === "user" && roots.has(callerId),
		canAdminister: actorKind === "user" && administrators.has(callerId),
	};
}

export async function loadSessionRole(
	database: DbQueryClient,
	workspace: OsWorkspaceRow | undefined,
	userId: string,
): Promise<OsCollaboratorRole | null> {
	if (!workspace || workspace.status !== "active") return null;
	const member = await getMemberAccessByUserId(
		database,
		workspace.organizationId,
		userId,
	);
	// Explicit shares cannot keep a suspended organization seat connected.
	if (member && member.status !== "active") return null;
	return (
		await loadWorkspaceAccess(database, workspace, userId, "user", {
			collaborators: false,
		})
	).role;
}
