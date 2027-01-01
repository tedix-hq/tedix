import {
	listPrivateWorkspaceIdsSharedWith,
	listSharedPrivateWorkspaceIds,
	listWorkspaceTediBuildIds,
} from "@tedix/db/queries/os-workspace-access/batch-reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import {
	getOsWorkspace,
	getOsWorkspacesByIds,
	isOsWorkspaceVisibleTo,
	type OsWorkspaceViewer,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { isOsWorkspaceBuildCollaborator } from "./workspace-collaborator-access";
import { inspectedWorkspaceId } from "./os-workspace-inspection";

/** Human calls retain their verified identity; autonomous tedis use the role graph. */
const viewers = new WeakMap<BaseContext, Promise<OsWorkspaceViewer>>();

export function resolveOsWorkspaceViewer(
	context: BaseContext,
): Promise<OsWorkspaceViewer> {
	let viewer = viewers.get(context);
	if (!viewer) {
		viewer = computeViewer(context);
		viewers.set(context, viewer);
	}
	return viewer;
}

/** Acting-user headers count only on the trusted service binding and for its bound tedi. */
export async function resolveOsWorkspacePrincipal(
	context: BaseContext,
): Promise<{ actorKind: "user" | "tedi"; actorId: string } | null> {
	if (context.authType === "user")
		return context.user?.sub
			? { actorKind: "user", actorId: context.user.sub }
			: null;
	if (
		(context.authType !== "service-binding" && context.authType !== "tedi") ||
		!context.tediId ||
		!context.organizationId
	)
		return null;
	const tedi = await getTediByIdForOrganization(
		context.db,
		context.tediId,
		context.organizationId,
	);
	if (!tedi || tedi.status !== "active") return null;
	const actingUser =
		context.authType === "service-binding" ? context.descopeUserId : undefined;
	if (
		actingUser &&
		tedi.ownerUserId !== actingUser &&
		tedi.descopeUserId !== actingUser
	)
		return null;
	if (actingUser && tedi.scope === "organization")
		return { actorKind: "user", actorId: actingUser };
	return { actorKind: "tedi", actorId: tedi.id };
}

async function computeViewer(context: BaseContext): Promise<OsWorkspaceViewer> {
	const principal = await resolveOsWorkspacePrincipal(context);
	if (principal?.actorKind === "tedi")
		return {
			userIds: [],
			onlyWorkspaceIds: await listWorkspaceTediBuildIds(
				context.db,
				context.organizationId!,
				principal.actorId,
			),
		};
	if (context.tediId && !principal)
		return { userIds: [], onlyWorkspaceIds: [] };
	const userIds = principal ? [principal.actorId] : [];
	// A private workspace can name its owner by their sign-in subject or the
	// canonical user ID from their verified organization membership.
	const memberUserId =
		context.authType === "user" ? context.organizationMembership?.userId : null;
	if (memberUserId && memberUserId !== principal?.actorId)
		userIds.push(memberUserId);
	const viewer = { userIds };
	const inspected = await inspectedWorkspaceId(context);
	return inspected ? { ...viewer, workspaceIds: [inspected] } : viewer;
}

const listViewers = new WeakMap<BaseContext, Promise<OsWorkspaceViewer>>();

/**
 * The viewer for lists of what is inside workspaces: files, apps, activity.
 * It adds the private workspaces a signed-in person was given to build in, so
 * a list shows what `assertOsWorkspaceVisible` lets them open. Lists of the
 * workspaces themselves keep shared ones apart and use
 * `resolveOsWorkspaceViewer`.
 */
export function resolveOsWorkspaceContentViewer(
	context: BaseContext,
): Promise<OsWorkspaceViewer> {
	let viewer = listViewers.get(context);
	if (!viewer) {
		viewer = computeContentViewer(context);
		listViewers.set(context, viewer);
	}
	return viewer;
}

async function computeContentViewer(
	context: BaseContext,
): Promise<OsWorkspaceViewer> {
	const userId = context.authType === "user" ? context.user?.sub : undefined;
	if (!userId || !context.organizationId)
		return resolveOsWorkspaceViewer(context);
	const [viewer, shared] = await Promise.all([
		resolveOsWorkspaceViewer(context),
		listPrivateWorkspaceIdsSharedWith(
			context.db,
			context.organizationId,
			userId,
		),
	]);
	return shared.length
		? { ...viewer, workspaceIds: [...(viewer.workspaceIds ?? []), ...shared] }
		: viewer;
}

/** The member the caller acts for, when it is exactly one human. */
export async function resolveOsWorkspaceOwnerCandidate(
	context: BaseContext,
): Promise<string | null> {
	const principal = await resolveOsWorkspacePrincipal(context);
	if (principal?.actorKind === "user") return principal.actorId;
	if (principal?.actorKind === "tedi") {
		const tedi = await getTediByIdForOrganization(
			context.db,
			principal.actorId,
			context.organizationId!,
		);
		return tedi?.scope === "personal" ? tedi.ownerUserId : null;
	}
	return null;
}

/**
 * Hide workspaces the caller cannot open. An owner-only action may explain
 * the denial to a tedi that already has build access.
 */
export async function assertOsWorkspaceVisible(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "visibility" | "ownerUserId"> &
		Partial<OsWorkspaceRow>,
	message = "OS workspace not found",
	options: {
		ownerOnly?: boolean;
		tediOwnerOnlyMessage?: (visibility: OsWorkspaceRow["visibility"]) => string;
	} = {},
): Promise<void> {
	if (
		(context.authType === "tedi" || context.authType === "service-binding") &&
		context.tediId
	) {
		const principal = await resolveOsWorkspacePrincipal(context);
		if (
			!principal ||
			!workspace.organizationId ||
			workspace.organizationId !== context.organizationId
		)
			throw createError(ErrorCodes.NOT_FOUND, message);
		const role = await readWorkspaceRuntimeRole(
			context.db,
			{ organizationId: workspace.organizationId, workspaceId: workspace.id },
			principal,
		);
		const ownerId = options.ownerOnly
			? await resolveOsWorkspaceOwnerCandidate(context)
			: null;
		if (role !== "build") throw createError(ErrorCodes.NOT_FOUND, message);
		if (!options.ownerOnly || (ownerId && workspace.ownerUserId === ownerId))
			return;
		if (options.tediOwnerOnlyMessage)
			throw createError(
				ErrorCodes.FORBIDDEN,
				options.tediOwnerOnlyMessage(workspace.visibility),
			);
		throw createError(ErrorCodes.NOT_FOUND, message);
	}
	if (workspace.visibility !== "private") return;
	if (
		isOsWorkspaceVisibleTo(workspace, await resolveOsWorkspaceViewer(context))
	)
		return;
	const callerId = context.authType === "user" ? context.user?.sub : undefined;
	if (
		!options.ownerOnly &&
		callerId &&
		workspace.organizationId &&
		(await isOsWorkspaceBuildCollaborator(
			context,
			workspace as OsWorkspaceRow,
			callerId,
		))
	)
		return;
	throw createError(ErrorCodes.NOT_FOUND, message);
}

/**
 * The workspaces among `workspaceIds` a signed-in person may see now: the rule
 * of `assertOsWorkspaceVisible` for many workspaces in at most two reads.
 */
export async function listOsWorkspacesVisibleToPerson(
	context: BaseContext,
	organizationId: string,
	workspaceIds: readonly string[],
): Promise<Map<string, OsWorkspaceRow>> {
	const userId = context.authType === "user" ? context.user?.sub : undefined;
	if (!userId || workspaceIds.length === 0) return new Map();
	const [rows, viewer] = await Promise.all([
		getOsWorkspacesByIds(context.db, { organizationId, workspaceIds }),
		resolveOsWorkspaceViewer(context),
	]);
	const hidden = [...rows.values()].filter(
		(row) =>
			row.visibility === "private" && !isOsWorkspaceVisibleTo(row, viewer),
	);
	const shared = await listSharedPrivateWorkspaceIds(
		context.db,
		organizationId,
		userId,
		hidden,
	).catch((error: unknown) => {
		// Fail closed: these workspaces are otherwise not visible.
		console.warn("os_collaborator_access_check_failed", {
			workspaces: hidden.length,
			exception: safeExceptionTopology(error),
		});
		return new Set<string>();
	});
	for (const row of hidden) if (!shared.has(row.id)) rows.delete(row.id);
	return rows;
}

/** Visibility of a workspace child (output, gadget) by its workspace id. */
export async function assertOsWorkspaceChildVisible(
	context: BaseContext,
	organizationId: string,
	workspaceId: string | null,
	message: string,
): Promise<void> {
	if (!workspaceId) return;
	const workspace = await getOsWorkspace(context.db, {
		organizationId,
		workspaceId,
	});
	if (workspace) await assertOsWorkspaceVisible(context, workspace, message);
}
