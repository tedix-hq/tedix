import type {
	OsAffectedCollaborator,
	OsCollaboratorLink,
	OsCollaboratorRole,
} from "@tedix/api-contract/schemas/os-collaborators";
import { diffRoles } from "@tedix/api-contract/utils/os-collaborator-graph";
import {
	severOsWorkspaceUserAccess,
	updateOsWorkspaceDirectGrantRole,
} from "@tedix/db/queries/os-collaborators/access-grants";
import { updateOsWorkspaceShareLink } from "@tedix/db/queries/os-collaborators/share-links";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { cutWorkspaceAppSessions } from "./os-app-session-revocation";
import {
	db,
	requireWorkspaceCollaboratorAccess,
	type WorkspaceAccess,
} from "./workspace-collaborator-access";
import {
	affectedView,
	callerHasOwnEdge,
	people,
	personView,
	requireGrantable,
} from "./workspace-sharing";

const ADMINISTER_DENIED =
	"Only the workspace owner or an organization admin can change access settings";

/**
 * Write a role or link change, then end live app sessions for anyone whose
 * access fell, and report them.
 */
async function applyAccessChange(
	context: BaseContext,
	access: WorkspaceAccess,
	write: () => Promise<void>,
): Promise<OsAffectedCollaborator[]> {
	const database = db(context);
	await write();
	const after = await loadWorkspaceAccess(
		database,
		access.workspace,
		access.callerId,
		context.authType === "user" ? "user" : "tedi",
	);
	const fell = diffRoles(access.roles, after.roles);
	await cutWorkspaceAppSessions(context.env, {
		organizationId: access.workspace.organizationId,
		workspaceId: access.workspace.id,
		principalIds: fell.map((change) => change.userId),
	});
	return affectedView(context, access, fell);
}

/**
 * Administrators can replace every grant to a person. Other builders can
 * change only their own grant. People they shared with follow, since an edge
 * never grants more than its sharer holds.
 */
export async function setWorkspaceCollaboratorRole(
	context: BaseContext,
	input: { workspaceId: string; userId: string; role: OsCollaboratorRole },
): Promise<OsAffectedCollaborator[]> {
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"sharing.write",
	);
	if (!access.canAdminister && !callerHasOwnEdge(access, input.userId))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You can only change access you gave directly",
		);
	requireGrantable(access, input.role);
	if (access.graph.roots.has(input.userId))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The owner's access can't be changed here",
		);
	const row = access.rows.collaborators.find((c) => c.userId === input.userId);
	if (!row || !access.roles.has(input.userId))
		throw createError(ErrorCodes.NOT_FOUND, "That person has no access");
	if (!access.canAdminister) {
		return applyAccessChange(context, access, async () => {
			const updated = await updateOsWorkspaceDirectGrantRole(db(context), {
				organizationId: access.workspace.organizationId,
				workspaceId: access.workspace.id,
				targetUserId: input.userId,
				sharerUserId: access.callerId,
				role: input.role,
			});
			if (!updated)
				throw createError(ErrorCodes.NOT_FOUND, "That grant no longer exists");
		});
	}
	return applyAccessChange(context, access, () =>
		severOsWorkspaceUserAccess(db(context), {
			organizationId: access.workspace.organizationId,
			workspaceId: access.workspace.id,
			targetUserId: input.userId,
			now: new Date().toISOString(),
			keepEdges: [
				{
					kind: row.principalKind === "tedi" ? "tedi" : "user",
					targetUserId: input.userId,
					targetEmail: row.email,
					targetName: row.name,
					sharerUserId: access.callerId,
					role: input.role,
				},
			],
		}),
	);
}

/** Change a link's label or role in place; its keys keep working. */
export async function updateWorkspaceShareLink(
	context: BaseContext,
	input: {
		workspaceId: string;
		linkId: string;
		role?: OsCollaboratorRole;
		label?: string | null;
	},
): Promise<{ link: OsCollaboratorLink; affected: OsAffectedCollaborator[] }> {
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"sharing.write",
	);
	if (!access.canAdminister)
		throw createError(ErrorCodes.FORBIDDEN, ADMINISTER_DENIED);
	if (input.role) requireGrantable(access, input.role);
	const existing = access.rows.links.find((link) => link.id === input.linkId);
	if (!existing || existing.revokedAt)
		throw createError(ErrorCodes.NOT_FOUND, "Share link not found");
	const set = {
		...(input.role ? { role: input.role } : {}),
		...(input.label !== undefined
			? { label: input.label?.trim() || null }
			: {}),
	};
	let updated = existing;
	const affected =
		Object.keys(set).length === 0
			? []
			: await applyAccessChange(context, access, async () => {
					const row = await updateOsWorkspaceShareLink(db(context), {
						organizationId: access.workspace.organizationId,
						workspaceId: access.workspace.id,
						linkId: existing.id,
						set,
					});
					if (!row)
						throw createError(ErrorCodes.NOT_FOUND, "Share link not found");
					updated = row;
				});
	const directory = await people(db(context), access, [updated.creatorUserId]);
	return {
		link: {
			id: updated.id,
			role: updated.role,
			label: updated.label,
			createdBy: personView(directory, updated.creatorUserId),
			createdAt: updated.createdAt,
			canRevoke: true,
			canEdit: true,
		},
		affected,
	};
}
