import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import {
	CATALOG_SURFACE_ENTRY,
	CatalogSurfaceConfigSchema,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import { OsWorkspaceResourceSlotSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { roleImpliesPermission } from "@tedix/auth/rbac";
import { findKernelRuntimeRunForOutputRevision } from "@tedix/db/queries/kernel-run-lookups";
import { getScopedOsShareLink } from "@tedix/db/queries/os-shares";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import {
	getOsGadget,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	getOsGadgetRevision,
	listOsGadgetRevisionsByIds,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	getOsWorkspaceResourceCopy,
	listOsWorkspaceResources,
} from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getRunSensitiveDataLatch } from "@tedix/db/queries/sensitive-data-latch";
import {
	linkWorkspaceId,
	stoppedByPrivateWorkspace,
} from "../../lib/os-share-guest-access";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";
import type { OsShareResourceType } from "@tedix/api-contract/schemas/os-share-links";
import {
	isInOutputFolder,
	outputFolderName,
} from "@tedix/api-contract/utils/os-output-folder";
import {
	assertOsWorkspaceVisible,
	resolveOsWorkspaceOwnerCandidate,
} from "../../services/os-workspace-visibility";
import { readFullOutputRevision } from "../../services/workspace-output-revisions";
import {
	getOsOutput,
	getOsOutputInWorkspace,
	listOsOutputFolders,
} from "../../services/workspace-output-storage-reads";
import { getRequestOrganizationMembership } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import { queryDb } from "./share-link-shared";
import { readWorkspaceAppOutputVersions } from "./os-app-output-versions";

/**
 * Bind the caller's organization into a resource lookup, or 404. `isPrivate`
 * says the resource sits in a private workspace the caller runs.
 */
export async function requireResource(
	context: BaseContext,
	resourceType: OsShareResourceType,
	resourceId: string,
	folderPath?: string | null,
	purpose: "link" | "list" = "link",
) {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	if (resourceType === "output") {
		const output = await getOsOutput(db, {
			organizationId,
			outputId: resourceId,
		});
		if (!output) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return {
			resource: output,
			title: output.title,
			isPrivate: await requireWorkspaceAuthority(
				context,
				output.workspaceId,
				"OS output not found",
			),
		};
	}
	if (resourceType === "gadget") {
		const gadget = await getOsGadget(db, {
			organizationId,
			gadgetId: resourceId,
		});
		if (!gadget) throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		return {
			resource: gadget,
			title: gadget.name,
			isPrivate: await requireWorkspaceAuthority(
				context,
				gadget.workspaceId,
				"OS app not found",
			),
		};
	}
	const workspace = await getOsWorkspace(db, {
		organizationId,
		workspaceId: resourceId,
	});
	if (!workspace) {
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	}
	const isPrivate = workspace.visibility === "private";
	if (isPrivate) await assertOsWorkspaceVisible(context, workspace);
	if (resourceType === "folder")
		return {
			resource: workspace,
			title: outputFolderName(folderPath),
			isPrivate,
		};
	if (isPrivate && purpose !== "list")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A private workspace has no link of its own. Invite people to it, or share one file or app from it.",
		);
	return { resource: workspace, title: workspace.name, isPrivate };
}

/** A folder exists while it holds a file, itself or in a folder inside it. */
export async function requireFolder(
	context: BaseContext,
	workspaceId: string,
	folderPath: string,
) {
	const folders = await listOsOutputFolders(queryDb(context), {
		organizationId: requireOrgId(context),
		workspaceId,
	});
	if (!folders.some((path) => isInOutputFolder(path, folderPath)))
		throw createError(ErrorCodes.NOT_FOUND, "This folder no longer exists");
}

/**
 * Sharing from a private workspace is for the people who run it: its owner
 * and its build collaborators. Anyone else gets NOT_FOUND, so they cannot
 * learn the workspace or its links exist. Returns whether it is private.
 */
async function requireWorkspaceAuthority(
	context: BaseContext,
	workspaceId: string | null,
	message: string,
): Promise<boolean> {
	if (!workspaceId) return false;
	const workspace = await getOsWorkspace(queryDb(context), {
		organizationId: requireOrgId(context),
		workspaceId,
	});
	if (!workspace || workspace.visibility !== "private") return false;
	await assertOsWorkspaceVisible(context, workspace, message);
	return true;
}

/**
 * One link in the caller's organization, or NOT_FOUND. A link to something in
 * a private workspace answers only the people who run that workspace.
 * `stopped` says the workspace's privacy keeps the link from opening.
 */
export async function requireLink(context: BaseContext, shareId: string) {
	const db = queryDb(context);
	const link = await getScopedOsShareLink(db, {
		organizationId: requireOrgId(context),
		shareLinkId: shareId,
	});
	if (!link) throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
	const isPrivate = await requireWorkspaceAuthority(
		context,
		await linkWorkspaceId(db, link),
		"OS share link not found",
	);
	if (link.resourceType === "selection")
		await requireAudience(context, isPrivate, async () => link.resourceId);
	return {
		link,
		isPrivate,
		stopped:
			isPrivate && stoppedByPrivateWorkspace(link, { visibility: "private" }),
	};
}

/**
 * `requireLink` for a change to who the link reaches: an organization owner
 * or admin, or whoever runs the private workspace the link's file is in.
 */
export async function requireAudienceLink(
	context: BaseContext,
	shareId: string,
) {
	const found = await requireLink(context, shareId);
	await requireAudience(context, found.isPrivate, () =>
		linkWorkspaceId(queryDb(context), found.link),
	);
	return found;
}

/** The same check for a file, app or folder that may not have a link yet. */
export async function requireAudience(
	context: BaseContext,
	isPrivate: boolean,
	workspaceIdOf: () => Promise<string | null>,
) {
	let allowed = isPrivate;
	if (context.authType === "user") {
		allowed ||= userHoldsPermission(context, "os:admin");
	} else {
		const callerId = await resolveOsWorkspaceOwnerCandidate(context);
		allowed = false;
		if (callerId) {
			if (isPrivate) {
				const workspaceId = await workspaceIdOf();
				allowed =
					workspaceId !== null &&
					(await readWorkspaceSessionRole(
						queryDb(context),
						workspaceId,
						callerId,
					)) === "build";
			} else {
				const member = await getRequestOrganizationMembership(
					context,
					requireOrgId(context),
					callerId,
				);
				allowed =
					member?.status === "active" &&
					(roleImpliesPermission([member.role], "os:admin") ||
						member.customPermissions?.includes("os:admin") === true);
			}
		}
	}
	if (!allowed)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an organization owner or admin can change who this link reaches",
		);
}

export async function requirePinnedRevision(
	context: BaseContext,
	resourceType: OsShareResourceType,
	resourceId: string,
	revisionId: string | undefined,
): Promise<string | null> {
	if (resourceType === "workspace" || resourceType === "folder") return null;
	if (!revisionId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Pinned share requires a revision",
		);
	}
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	if (resourceType === "output") {
		const revision = await readFullOutputRevision(db, {
			organizationId,
			revisionId,
		});
		if (!revision || revision.outputId !== resourceId) {
			throw createError(ErrorCodes.NOT_FOUND, "OS output revision not found");
		}
		return revision.id;
	}
	const revision = await getOsGadgetRevision(db, {
		organizationId,
		revisionId,
	});
	if (!revision || revision.gadgetId !== resourceId) {
		throw createError(ErrorCodes.NOT_FOUND, "OS app revision not found");
	}
	return revision.id;
}

export async function pinnedWorkspaceSnapshot(
	context: BaseContext,
	workspaceId: string,
) {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	const workspace = await getOsWorkspace(db, { organizationId, workspaceId });
	if (!workspace)
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	const gadgets = await listOsGadgets(db, organizationId, {
		workspaceId,
		status: "active",
		limit: 200,
	});
	const revisions = await listOsGadgetRevisionsByIds(db, {
		organizationId,
		revisionIds: gadgets.flatMap(({ currentRevisionId }) =>
			currentRevisionId ? [currentRevisionId] : [],
		),
	});
	const items = gadgets.map((gadget) => {
		const revision = revisions.get(gadget.currentRevisionId ?? "");
		return {
			id: gadget.id,
			name: gadget.name,
			description: gadget.description,
			revision: revision
				? {
						id: revision.id,
						revision: revision.revision,
						manifest: JSON.parse(revision.manifest),
					}
				: null,
		};
	});
	return JSON.stringify({
		workspace: {
			id: workspace.id,
			name: workspace.name,
			description: workspace.description,
		},
		gadgets: items,
	});
}

export async function pinnedCatalogSheetSnapshot(
	context: BaseContext,
	app: { id: string; workspaceId: string },
	revisionId: string,
) {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	const revision = await getOsGadgetRevision(db, {
		organizationId,
		revisionId,
	});
	if (!revision || revision.gadgetId !== app.id) return null;
	const manifest = JSON.parse(revision.manifest);
	if (manifest?.entry !== CATALOG_SURFACE_ENTRY) return null;
	const config = CatalogSurfaceConfigSchema.safeParse(manifest.config);
	if (!config.success) return null;
	const { workspaceId } = app;
	const scope = { organizationId, workspaceId };
	const slots = [
		...new Set(
			Object.values(config.data.dataSources ?? {}).map(({ slot }) => slot),
		),
	].filter((slot) => OsWorkspaceResourceSlotSchema.safeParse(slot).success);
	const sheetRevisions: Record<string, string> = Object.create(null);
	for (let offset = 0; offset < slots.length; offset += 50) {
		const resources = await listOsWorkspaceResources(db, {
			...scope,
			status: "active",
			slots: slots.slice(offset, offset + 50),
		});
		const bindings = new Map<string, string>();
		for (const resource of resources) {
			if (
				resource.slot &&
				resource.providerId === "tedix" &&
				resource.resourceType === "output" &&
				resource.providerResourceId &&
				!bindings.has(resource.slot)
			)
				bindings.set(resource.slot, resource.providerResourceId);
		}
		const files = (
			await Promise.all(
				[...new Set(bindings.values())].map((id) =>
					getOsOutputInWorkspace(db, scope, id),
				),
			)
		).flatMap((output) =>
			output?.kind === "sheet" &&
			output.status === "active" &&
			output.currentRevisionId
				? [{ outputId: output.id, revisionId: output.currentRevisionId }]
				: [],
		);
		if (!files.length) continue;
		const pinned = await readWorkspaceAppOutputVersions(
			context,
			{ workspaceId, gadgetId: app.id, mayPin: true },
			{ view: "pin", files },
		);
		const revisions = new Map(
			pinned.files.map((file) => [file.outputId, file.revisionId]),
		);
		for (const [slot, outputId] of bindings) {
			const id = revisions.get(outputId);
			if (id) sheetRevisions[slot] = id;
		}
	}
	return JSON.stringify({ sheetRevisions });
}

export async function requireShareableOutputRevision(
	context: BaseContext,
	outputId: string,
	revisionId: string | null,
) {
	const organizationId = requireOrgId(context);
	const output = await getOsOutput(queryDb(context), {
		organizationId,
		outputId,
	});
	const selectedRevisionId = revisionId ?? output?.currentRevisionId;
	const revision = selectedRevisionId
		? await readFullOutputRevision(queryDb(context), {
				organizationId,
				workspaceId: output?.workspaceId ?? undefined,
				revisionId: selectedRevisionId,
			})
		: null;
	if (!revision?.accessEnvelope) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"We can't tell where this version's content came from, so it can't be shared",
		);
	}
	let rawEnvelope: unknown;
	try {
		rawEnvelope = JSON.parse(revision.accessEnvelope);
	} catch {
		rawEnvelope = null;
	}
	const parsed = OsDerivedAccessEnvelopeSchema.safeParse(rawEnvelope);
	if (!parsed.success) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This version's source record is damaged, so it can't be shared",
		);
	}
	await requireUnlatchedAuthoringRun(context, outputId, revision.id);
	for (const source of parsed.data.sources) {
		const resource = await getOsWorkspaceResourceCopy(queryDb(context), {
			organizationId,
			workspaceId: source.workspaceId,
			resourceId: source.workspaceResourceId,
		});
		if (
			!resource ||
			resource.status !== "active" ||
			resource.connectionScope !== source.connectionScope ||
			resource.providerId !== source.providerId ||
			resource.resourceType !== source.resourceType ||
			resource.providerResourceId !== source.providerResourceId
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Something this version was made from is no longer available, so it can't be shared",
			);
		}
		const availability = await resolveWorkspaceResourceAvailability(context, {
			...resource,
			requiredScopes: source.requiredScopes,
		});
		if (availability.status !== "available") {
			throw createError(
				ErrorCodes.CONFLICT,
				"An account this version was made from can't be checked right now, so it can't be shared",
			);
		}
	}
}

/**
 * A share link is public egress. When the Home run that saved this version
 * read data marked sensitive, the link waits until an owner or admin reviews
 * the run and clears its lock.
 */
async function requireUnlatchedAuthoringRun(
	context: BaseContext,
	outputId: string,
	revisionId: string,
): Promise<void> {
	const organizationId = requireOrgId(context);
	const run = await findKernelRuntimeRunForOutputRevision(queryDb(context), {
		organizationId,
		outputId,
		revisionId,
	});
	if (!run) return;
	const state = await getRunSensitiveDataLatch(context.db, {
		organizationId,
		runRef: { kind: "kernel_run", id: run.id },
	});
	if (!state.latch) return;
	throw createError(
		ErrorCodes.CONFLICT,
		`This version can't be shared yet: the run that made it read data marked sensitive (${state.latch.source.toolId}). An owner or admin reviews that run and clears its sensitive-data lock (clear_run_sensitive_data_latch for kernel_run ${run.id}); then try again.`,
	);
}
