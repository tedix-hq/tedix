import {
	operationsForRole,
	type OsWorkspaceCapability,
} from "@tedix/api-contract/schemas/os-collaborators";
import {
	listTedixPeople,
	nameForEveryone,
} from "@tedix/db/queries/os-collaborators/people";
import { grantOsWorkspaceAccess } from "@tedix/db/queries/os-collaborators/access-grants";
import { getActiveOsWorkspaceShareLinkByKeyHash } from "@tedix/db/queries/os-collaborators/share-links";
import { listWorkspaceOutputIndexCurrentAccess } from "@tedix/db/queries/workspace-feed/read";
import { recordOsWorkspaceCollaboratorOpen } from "@tedix/db/queries/os-collaborators/shared-workspaces";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import {
	getOsGadget,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { listOsGadgetRevisionsByIds } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { workspaceAccessDecider } from "../lib/access-decider";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { listBoundOutputEditorFiles } from "./os-output-editor-binding";
import { inspectedWorkspaceId } from "./os-workspace-inspection";
import {
	ACCESS_DENIED,
	db,
	findWorkspace,
	requireCollaboratorIdentity,
	requireWorkspaceCollaboratorAccess,
} from "./workspace-collaborator-access";
import { hashWorkspaceShareKey } from "./workspace-share-keys";

export async function ownerName(
	database: DbQueryClient,
	workspace: OsWorkspaceRow,
): Promise<string | null> {
	if (workspace.visibility === "private" && workspace.ownerUserId) {
		const [owner] = await listTedixPeople(database, [workspace.ownerUserId]);
		return owner?.name ?? owner?.email ?? null;
	}
	const organization = await getOrganizationProfile(
		database,
		workspace.organizationId,
	);
	return organization?.name ?? null;
}

async function openedApps(database: DbQueryClient, workspace: OsWorkspaceRow) {
	const gadgets = await listOsGadgets(database, workspace.organizationId, {
		workspaceId: workspace.id,
		status: "active",
		limit: 50,
	});
	const scope = {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	};
	const [revisions, files] = await Promise.all([
		listOsGadgetRevisionsByIds(database, {
			organizationId: workspace.organizationId,
			revisionIds: gadgets.flatMap((gadget) =>
				gadget.currentRevisionId ? [gadget.currentRevisionId] : [],
			),
		}),
		listBoundOutputEditorFiles(database, scope).then(async (editors) => {
			const current = new Map(
				(
					await listWorkspaceOutputIndexCurrentAccess(database, {
						organizationId: workspace.organizationId,
						outputIds: [...editors.values()],
					})
				).map((output) => [output.outputId, output]),
			);
			return new Map(
				[...editors].map(([gadgetId, outputId]) => [
					gadgetId,
					current.get(outputId),
				]),
			);
		}),
	]);
	return gadgets.flatMap((gadget) => {
		// A file's editor is shown as the file: by its current title, and only
		// while the file is not archived.
		const file = files.get(gadget.id);
		if (files.has(gadget.id) && file?.status !== "active") return [];
		const revision = gadget.currentRevisionId
			? revisions.get(gadget.currentRevisionId)
			: undefined;
		let entry: string | null = null;
		try {
			const manifest = revision
				? (JSON.parse(revision.manifest) as { entry?: unknown })
				: null;
			entry = typeof manifest?.entry === "string" ? manifest.entry : null;
		} catch {
			entry = null;
		}
		return [
			{
				id: gadget.id,
				name: file ? file.title : gadget.name,
				description: file ? null : gadget.description,
				entry,
			},
		];
	});
}

/**
 * Redeem an optional share key and open the workspace in one call. The
 * returned capability carries the role computed on this open and the
 * operations it allows; a runtime checks every call against it.
 */
export async function openWorkspaceAsCollaborator(
	context: BaseContext,
	input: { workspaceId: string; appId?: string; shareKey?: string },
) {
	const callerId = requireCollaboratorIdentity(context);
	const database = db(context);
	const workspace = await findWorkspace(database, input.workspaceId);
	if (
		context.authType !== "user" &&
		workspace.organizationId !== context.organizationId
	)
		throw createError(ErrorCodes.FORBIDDEN, ACCESS_DENIED);
	const now = new Date().toISOString();
	if (input.shareKey) {
		const link = await getActiveOsWorkspaceShareLinkByKeyHash(database, {
			workspaceId: workspace.id,
			keyHash: await hashWorkspaceShareKey(input.shareKey),
		});
		if (link) {
			const pre = await loadWorkspaceAccess(
				database,
				workspace,
				callerId,
				context.authType === "user" ? "user" : "tedi",
			);
			if (!pre.isRoot) {
				const [person] = await listTedixPeople(database, [callerId]);
				await grantOsWorkspaceAccess(database, {
					organizationId: workspace.organizationId,
					workspaceId: workspace.id,
					now,
					edges: [
						{
							kind: "link",
							targetKind: context.authType === "user" ? "user" : "tedi",
							linkId: link.id,
							targetUserId: callerId,
							targetEmail: person?.email ?? context.user?.email ?? null,
							targetName: person?.name ?? null,
						},
					],
				});
			}
		}
	}
	const access = await loadWorkspaceAccess(
		database,
		workspace,
		callerId,
		context.authType === "user" ? "user" : "tedi",
	);
	if (!access.role) throw createError(ErrorCodes.FORBIDDEN, ACCESS_DENIED);
	const requireApp = async (gadgetId: string) => {
		const gadget = await getOsGadget(database, {
			organizationId: workspace.organizationId,
			gadgetId,
		});
		if (
			!gadget ||
			gadget.workspaceId !== workspace.id ||
			gadget.status !== "active"
		)
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
	};
	const [owner, apps] = await Promise.all([
		ownerName(database, workspace),
		openedApps(database, workspace),
		input.appId ? requireApp(input.appId) : null,
	]);
	if (!access.isRoot) {
		await recordOsWorkspaceCollaboratorOpen(database, {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			userId: callerId,
			title: workspace.name,
			ownerName: owner,
			now,
		});
	}
	const capability: OsWorkspaceCapability = {
		workspaceId: workspace.id,
		appId: input.appId ?? null,
		role: access.role,
		operations: operationsForRole(access.role),
		actingUserId: callerId,
		openedAt: now,
	};
	return {
		workspace: { id: workspace.id, title: workspace.name, ownerName: owner },
		role: access.role,
		isOwner: access.isRoot,
		mayAskForMore:
			access.role !== "build" && workspaceAccessDecider(workspace) !== null,
		capability,
		apps,
	};
}

/** The only collaborator fields a live workspace roster may disclose. */
export async function getWorkspacePresenceIdentity(
	context: BaseContext,
	workspaceId: string,
) {
	// An inspector's chat socket is read-only; the workspace object refuses
	// every frame that would change something.
	if ((await inspectedWorkspaceId(context)) === workspaceId) {
		const userId = context.user!.sub!;
		const [person] = await listTedixPeople(db(context), [userId]);
		return {
			workspaceId,
			userId,
			displayName: nameForEveryone(person) || "Organization admin",
			role: "inspect" as const,
		};
	}
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"presence.read",
		{ collaborators: false },
	);
	const [person] = await listTedixPeople(db(context), [access.callerId]);
	return {
		workspaceId: access.workspace.id,
		userId: access.callerId,
		displayName: nameForEveryone(person) || "Teammate",
		role:
			access.workspace.visibility === "private" &&
			access.workspace.ownerUserId === access.callerId
				? ("owner" as const)
				: access.role!,
	};
}
