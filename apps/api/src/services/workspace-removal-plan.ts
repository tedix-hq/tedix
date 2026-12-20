import type {
	OsCollaboratorTarget,
	OsWorkspaceLeaveStatus,
} from "@tedix/api-contract/schemas/os-collaborators";
import type { GraphChange } from "@tedix/api-contract/utils/os-collaborator-graph";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	requireCollaboratorIdentity,
	requireWorkspaceCollaboratorAccess,
	type WorkspaceAccess,
} from "./workspace-collaborator-access";

export function callerHasOwnEdge(
	access: WorkspaceAccess,
	targetId: string,
): boolean {
	return access.rows.edges.some(
		(edge) =>
			edge.kind !== "link" &&
			edge.targetUserId === targetId &&
			edge.sharerUserId === access.callerId,
	);
}

type RemovalPlan = {
	change: GraphChange;
	sharerUserId?: string;
};

/**
 * Whether the caller can leave. Only access someone gave them by name can be
 * left: an owner stays, a member of an organization workspace still has the
 * organization's access, and a share link that is still on would let them
 * straight back in.
 */
export function workspaceLeaveStatus(
	access: WorkspaceAccess,
): OsWorkspaceLeaveStatus {
	if (access.isRoot)
		return access.workspace.visibility === "private" ? "owner" : "organization";
	const activeLinks = new Set(
		access.rows.links.filter((link) => !link.revokedAt).map((link) => link.id),
	);
	const throughLink = access.rows.edges.some(
		(edge) =>
			edge.kind === "link" &&
			edge.targetUserId === access.callerId &&
			edge.linkId !== null &&
			activeLinks.has(edge.linkId),
	);
	return throughLink ? "link" : "allowed";
}

const LEAVE_REFUSED: Record<
	Exclude<OsWorkspaceLeaveStatus, "allowed">,
	string
> = {
	owner: "You own this workspace, so you can't leave it",
	organization:
		"Everyone in the organization has access to this workspace, so you can't leave it",
	link: "You have access through a share link, so leaving wouldn't remove it. Ask the owner to turn the link off",
};

function isSelfRemoval(
	context: BaseContext,
	target: OsCollaboratorTarget,
): boolean {
	return (
		target.kind === "user" &&
		target.userId === requireCollaboratorIdentity(context)
	);
}

/**
 * Removing other people needs the sharing permission. Removing yourself needs
 * only that you can open the workspace, whatever your role.
 */
export function requireRemovalAccess(
	context: BaseContext,
	input: { workspaceId: string; target: OsCollaboratorTarget },
): Promise<WorkspaceAccess> {
	return requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		isSelfRemoval(context, input.target) ? "metadata.read" : "sharing.write",
	);
}

export function planRemoval(
	access: WorkspaceAccess,
	target: OsCollaboratorTarget,
): RemovalPlan {
	if (target.kind === "link") {
		const link = access.rows.links.find((row) => row.id === target.linkId);
		if (!link || link.revokedAt)
			throw createError(ErrorCodes.NOT_FOUND, "Share link not found");
		if (!access.isRoot && link.creatorUserId !== access.callerId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the owner or the link's creator can revoke it",
			);
		return { change: { revokedLinkId: link.id } };
	}
	if (target.userId === access.callerId) {
		const status = workspaceLeaveStatus(access);
		if (status !== "allowed")
			throw createError(ErrorCodes.BAD_REQUEST, LEAVE_REFUSED[status]);
		return { change: { removedUserId: target.userId } };
	}
	if (access.graph.roots.has(target.userId))
		throw createError(ErrorCodes.BAD_REQUEST, "The owner can't be removed");
	if (access.isRoot) return { change: { removedUserId: target.userId } };
	if (!callerHasOwnEdge(access, target.userId))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You can only remove people you added",
		);
	return {
		change: {
			removedEdge: { targetId: target.userId, sharerId: access.callerId },
		},
		sharerUserId: access.callerId,
	};
}
