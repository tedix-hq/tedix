import {
	collaboratorRoleAtLeast,
	type OsAffectedCollaborator,
	type OsCollaborator,
	type OsCollaboratorLink,
	type OsCollaboratorRole,
	type OsCollaboratorTarget,
	type OsWorkspaceLeaveStatus,
} from "@tedix/api-contract/schemas/os-collaborators";
import {
	computeEffectiveRoles,
	diffRoles,
	type GraphChange,
	planKeptUserEdges,
	type RoleChange,
} from "@tedix/api-contract/utils/os-collaborator-graph";
import { getOsWorkspaceForCollaboration } from "@tedix/db/queries/os-collaborators/permission-graph";
import {
	findTedixPersonByEmail,
	findWorkspaceTedi,
	listTedixPeople,
	type TedixPersonResult,
} from "@tedix/db/queries/os-collaborators/people";
import {
	grantOsWorkspaceAccess,
	type OsWorkspaceEdgeInput,
	severOsWorkspaceUserAccess,
} from "@tedix/db/queries/os-collaborators/access-grants";
import {
	addOsWorkspaceShareKey,
	createOrReuseOsWorkspaceDefaultShareLink,
	createOsWorkspaceShareLink,
	revokeOsWorkspaceShareLink,
} from "@tedix/db/queries/os-collaborators/share-links";
import {
	dismissOsSharedWorkspace,
	listOsSharedWorkspacesForUser,
	recordOsWorkspaceShareNotice,
} from "@tedix/db/queries/os-collaborators/shared-workspaces";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { cutWorkspaceAppSessions } from "./os-app-session-revocation";
import {
	db,
	requireCollaboratorIdentity,
	requireWorkspaceCollaboratorAccess,
	type WorkspaceAccess,
} from "./workspace-collaborator-access";
import { ownerName } from "./workspace-collaborator-open";
import {
	generateWorkspaceShareKey,
	hashWorkspaceShareKey,
} from "./workspace-share-keys";
import { notifyWorkspaceShared } from "./workspace-share-push";

export async function people(
	database: DbQueryClient,
	access: WorkspaceAccess,
	userIds: readonly string[],
): Promise<Map<string, TedixPersonResult>> {
	const known = new Map<string, TedixPersonResult>();
	for (const row of access.rows.collaborators)
		known.set(row.userId, {
			userId: row.userId,
			email: row.email ?? "",
			name: row.name,
			principalKind: row.principalKind,
		});
	const missing = userIds.filter((id) => !known.has(id));
	for (const person of await listTedixPeople(database, missing))
		known.set(person.userId, person);
	return known;
}

export function personView(
	directory: Map<string, TedixPersonResult>,
	userId: string,
) {
	const person = directory.get(userId);
	return {
		userId,
		principalKind: person?.principalKind ?? "user",
		email: person?.email || null,
		name: person?.name ?? null,
	};
}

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

export async function listWorkspaceSharing(
	context: BaseContext,
	workspaceId: string,
) {
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"sharing.read",
	);
	const database = db(context);
	const ids = new Set<string>();
	for (const edge of access.rows.edges) {
		ids.add(edge.targetUserId);
		if (edge.sharerUserId) ids.add(edge.sharerUserId);
	}
	for (const link of access.rows.links) ids.add(link.creatorUserId);
	const directory = await people(database, access, [...ids]);
	const label = (userId: string) => {
		const person = personView(directory, userId);
		return person.name ?? person.email ?? "Someone";
	};
	const collaborators: OsCollaborator[] = access.rows.collaborators
		.filter((row) => !access.graph.roots.has(row.userId))
		.flatMap((row) => {
			const role = access.roles.get(row.userId);
			if (!role) return [];
			const addedBy = access.rows.edges
				.filter((edge) => edge.targetUserId === row.userId)
				.map((edge) => {
					if (edge.kind !== "link" && edge.sharerUserId)
						return access.roles.has(edge.sharerUserId)
							? label(edge.sharerUserId)
							: null;
					const link = access.rows.links.find((l) => l.id === edge.linkId);
					return link && !link.revokedAt
						? `Link${link.label ? ` "${link.label}"` : ""}`
						: null;
				})
				.filter((value): value is string => value !== null);
			return [
				{
					...personView(directory, row.userId),
					role,
					addedBy,
					canRemove: access.isRoot || callerHasOwnEdge(access, row.userId),
					canChangeRole:
						access.canAdminister ||
						(access.role === "build" && callerHasOwnEdge(access, row.userId)),
					lastOpenedAt: row.lastOpenedAt,
				},
			];
		});
	const links: OsCollaboratorLink[] = access.rows.links
		.filter((link) => !link.revokedAt)
		.map((link) => ({
			id: link.id,
			role: link.role,
			label: link.label,
			createdBy: personView(directory, link.creatorUserId),
			createdAt: link.createdAt,
			canRevoke: access.isRoot || link.creatorUserId === access.callerId,
			canEdit: access.canAdminister,
		}));
	return {
		role: access.role as OsCollaboratorRole,
		isOwner: access.isRoot,
		ownerName: await ownerName(database, access.workspace),
		collaborators,
		links,
	};
}

export function requireGrantable(
	access: WorkspaceAccess,
	role: OsCollaboratorRole,
): void {
	if (!collaboratorRoleAtLeast(access.role, role))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You can't grant a role higher than your own",
		);
}

export async function addWorkspaceCollaborator(
	context: BaseContext,
	input: {
		workspaceId: string;
		email?: string;
		tediId?: string;
		role: OsCollaboratorRole;
	},
): Promise<OsCollaborator> {
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"sharing.write",
	);
	requireGrantable(access, input.role);
	const database = db(context);
	const person = input.tediId
		? await findWorkspaceTedi(database, {
				organizationId: access.workspace.organizationId,
				tediId: input.tediId,
			})
		: input.email
			? await findTedixPersonByEmail(database, input.email)
			: undefined;
	if (!person)
		throw createError(
			ErrorCodes.NOT_FOUND,
			input.tediId
				? "No active tedi in this workspace's organization"
				: "No Tedix account uses that email. Send them a share link instead.",
		);
	if (
		person.userId === access.callerId ||
		access.graph.roots.has(person.userId)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"That person already has full access",
		);
	await grantOsWorkspaceAccess(database, {
		organizationId: access.workspace.organizationId,
		workspaceId: access.workspace.id,
		now: new Date().toISOString(),
		edges: [
			{
				kind: person.principalKind === "tedi" ? "tedi" : "user",
				targetUserId: person.userId,
				targetEmail: person.email,
				targetName: person.name,
				sharerUserId: access.callerId,
				role: input.role,
			},
		],
	});
	const after = await loadWorkspaceAccess(
		database,
		access.workspace,
		access.callerId,
		context.authType === "user" ? "user" : "tedi",
	);
	const [sharer] = await listTedixPeople(database, [access.callerId]);
	// Tell the person only when this call is what gave them access: not when
	// it changed the role of someone who already had it, and not when the
	// stored grant gives them no role after all.
	if (
		person.principalKind !== "tedi" &&
		!access.roles.has(person.userId) &&
		after.roles.has(person.userId)
	)
		await tellPersonAboutShare(context, database, {
			workspace: access.workspace,
			inviteeUserId: person.userId,
			sharerUserId: access.callerId,
			sharerName: sharer?.name ?? sharer?.email ?? null,
		});
	return {
		userId: person.userId,
		principalKind: person.principalKind ?? "user",
		email: person.email,
		name: person.name,
		role: after.roles.get(person.userId) ?? input.role,
		addedBy: [sharer?.name ?? sharer?.email ?? "You"],
		canRemove: true,
		canChangeRole: access.role === "build",
		lastOpenedAt: null,
	};
}

/**
 * After a person was given access by name: list the workspace as new under
 * their "Shared with you" and send a browser push to their devices. Telling
 * them is best effort; the access they were given stands if it fails.
 */
async function tellPersonAboutShare(
	context: BaseContext,
	database: DbQueryClient,
	input: {
		workspace: OsWorkspaceRow;
		inviteeUserId: string;
		sharerUserId: string;
		sharerName: string | null;
	},
): Promise<void> {
	try {
		await recordOsWorkspaceShareNotice(database, {
			organizationId: input.workspace.organizationId,
			workspaceId: input.workspace.id,
			userId: input.inviteeUserId,
			title: input.workspace.name,
			ownerName: await ownerName(database, input.workspace),
		});
		await notifyWorkspaceShared(context, database, input);
	} catch (error) {
		console.warn("os_workspace_share_notice_failed", {
			workspaceId: input.workspace.id,
			exception: safeExceptionTopology(error),
		});
	}
}

/** Most never-opened entries one list read rechecks access for. */
const NEW_SHARED_WORKSPACE_LIMIT = 10;

/**
 * The caller's "Shared with you" list. A workspace they were told about and
 * have not opened is listed as new only while they still have access, so a
 * share that was taken back before they looked leaves no name behind.
 */
export async function listSharedWorkspaces(context: BaseContext) {
	const userId = requireCollaboratorIdentity(context);
	const database = db(context);
	const rows = await listOsSharedWorkspacesForUser(database, {
		userId,
		limit: 100,
	});
	const items = [];
	let checks = NEW_SHARED_WORKSPACE_LIMIT;
	for (const row of rows) {
		const isNew = !row.firstOpenedAt;
		if (isNew) {
			if (checks <= 0) continue;
			checks -= 1;
			const workspace = await getOsWorkspaceForCollaboration(database, {
				workspaceId: row.workspaceId,
			});
			if (
				!workspace ||
				workspace.status !== "active" ||
				!(
					await loadWorkspaceAccess(database, workspace, userId, "user", {
						collaborators: false,
					})
				).role
			)
				continue;
		}
		items.push({
			workspaceId: row.workspaceId,
			title: row.cachedTitle ?? "Shared workspace",
			ownerName: row.cachedOwnerName,
			firstOpenedAt: row.firstOpenedAt ?? row.createdAt,
			lastOpenedAt: row.lastOpenedAt ?? row.createdAt,
			isNew,
		});
	}
	return { items };
}

/**
 * A link without a label is the caller's default link at that role: asking
 * again returns the same link with a new key, so one person does not pile up
 * links in a workspace. A label makes a separate link each time.
 */
export async function createWorkspaceShareLink(
	context: BaseContext,
	input: { workspaceId: string; role: OsCollaboratorRole; label?: string },
): Promise<{ link: OsCollaboratorLink; key: string }> {
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"sharing.write",
	);
	requireGrantable(access, input.role);
	const key = generateWorkspaceShareKey();
	const database = db(context);
	const label = input.label?.trim() || null;
	const values = {
		organizationId: access.workspace.organizationId,
		workspaceId: access.workspace.id,
		id: crypto.randomUUID(),
		creatorUserId: access.callerId,
		role: input.role,
		keyHash: await hashWorkspaceShareKey(key),
		now: new Date().toISOString(),
	};
	const link = label
		? await createOsWorkspaceShareLink(database, { ...values, label })
		: await createOrReuseOsWorkspaceDefaultShareLink(database, values);
	const [creator] = await listTedixPeople(database, [access.callerId]);
	return {
		key,
		link: {
			id: link.id,
			role: link.role,
			label: link.label,
			createdBy: {
				principalKind: context.authType === "user" ? "user" : "tedi",
				userId: access.callerId,
				email: creator?.email ?? null,
				name: creator?.name ?? null,
			},
			createdAt: link.createdAt,
			canRevoke: true,
			canEdit: access.canAdminister,
		},
	};
}

export async function copyWorkspaceShareLink(
	context: BaseContext,
	input: { workspaceId: string; linkId: string },
): Promise<{ key: string }> {
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		"sharing.write",
	);
	const key = generateWorkspaceShareKey();
	const added = await addOsWorkspaceShareKey(db(context), {
		organizationId: access.workspace.organizationId,
		workspaceId: access.workspace.id,
		linkId: input.linkId,
		keyHash: await hashWorkspaceShareKey(key),
		now: new Date().toISOString(),
	});
	if (!added) throw createError(ErrorCodes.NOT_FOUND, "Share link not found");
	return { key };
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
function requireRemovalAccess(
	context: BaseContext,
	input: { workspaceId: string; target: OsCollaboratorTarget },
): Promise<WorkspaceAccess> {
	return requireWorkspaceCollaboratorAccess(
		context,
		input.workspaceId,
		isSelfRemoval(context, input.target) ? "metadata.read" : "sharing.write",
	);
}

function planRemoval(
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

export async function affectedView(
	context: BaseContext,
	access: WorkspaceAccess,
	changes: RoleChange[],
): Promise<OsAffectedCollaborator[]> {
	const directory = await people(
		db(context),
		access,
		changes.map((change) => change.userId),
	);
	return changes
		.filter((change) => !access.graph.roots.has(change.userId))
		.map((change) => ({
			...personView(directory, change.userId),
			oldRole: change.oldRole,
			newRole: change.newRole,
		}));
}

export async function previewWorkspaceRemoval(
	context: BaseContext,
	input: { workspaceId: string; target: OsCollaboratorTarget },
): Promise<OsAffectedCollaborator[]> {
	const access = await requireRemovalAccess(context, input);
	const plan = planRemoval(access, input.target);
	const after = computeEffectiveRoles(access.graph, plan.change);
	return affectedView(context, access, diffRoles(access.roles, after));
}

export async function removeWorkspaceAccess(
	context: BaseContext,
	input: {
		workspaceId: string;
		target: OsCollaboratorTarget;
		keepUserIds: string[];
	},
): Promise<OsAffectedCollaborator[]> {
	const access = await requireRemovalAccess(context, input);
	const plan = planRemoval(access, input.target);
	const predicted = computeEffectiveRoles(access.graph, plan.change);
	const affected = diffRoles(access.roles, predicted);
	const callerRoleAfter = predicted.get(access.callerId);
	const removedId =
		input.target.kind === "user" ? input.target.userId : undefined;
	const keepEdges: OsWorkspaceEdgeInput[] = callerRoleAfter
		? planKeptUserEdges({
				callerId: access.callerId,
				callerRole: callerRoleAfter,
				affected: affected.filter((change) => change.userId !== removedId),
				keepUserIds: input.keepUserIds,
			}).map((edge) => {
				const row = access.rows.collaborators.find(
					(c) => c.userId === edge.targetId,
				);
				return {
					kind: row?.principalKind === "tedi" ? "tedi" : "user",
					targetUserId: edge.targetId,
					targetEmail: row?.email ?? null,
					targetName: row?.name ?? null,
					sharerUserId: edge.sharerId,
					role: edge.role,
				};
			})
		: [];
	const database = db(context);
	const scope = {
		organizationId: access.workspace.organizationId,
		workspaceId: access.workspace.id,
		keepEdges,
		now: new Date().toISOString(),
	};
	if (input.target.kind === "link") {
		await revokeOsWorkspaceShareLink(database, {
			...scope,
			linkId: input.target.linkId,
		});
	} else {
		await severOsWorkspaceUserAccess(database, {
			...scope,
			targetUserId: input.target.userId,
			sharerUserId: plan.sharerUserId,
		});
	}
	const after = await loadWorkspaceAccess(
		database,
		access.workspace,
		access.callerId,
		context.authType === "user" ? "user" : "tedi",
	);
	const fell = diffRoles(access.roles, after.roles);
	// Anyone whose role fell may still hold a signed app session or be inside
	// an app call; the workspace's app host cuts them and restarts its apps.
	await cutWorkspaceAppSessions(context.env, {
		organizationId: access.workspace.organizationId,
		workspaceId: access.workspace.id,
		principalIds: fell.map((change) => change.userId),
	});
	return affectedView(context, access, fell);
}

/**
 * The caller removes their own access, through the same removal as above, and
 * the workspace drops off their "Shared with you" list.
 */
export async function leaveWorkspace(
	context: BaseContext,
	input: { workspaceId: string },
): Promise<void> {
	const userId = requireCollaboratorIdentity(context);
	await removeWorkspaceAccess(context, {
		workspaceId: input.workspaceId,
		target: { kind: "user", userId },
		keepUserIds: [],
	});
	await dismissOsSharedWorkspace(db(context), {
		workspaceId: input.workspaceId,
		userId,
		now: new Date().toISOString(),
	});
}
