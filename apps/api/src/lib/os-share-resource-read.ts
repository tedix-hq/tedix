import type { OsShareLink } from "@tedix/api-contract/schemas/os-share-links";
import {
	CATALOG_SURFACE_ENTRY,
	CatalogSheetSnapshotSchema,
	CatalogSurfaceConfigSchema,
} from "@tedix/api-contract/schemas/os-catalog-surface";
/** The resource a Tedix OS share link shows: its output, app or workspace. */

import type {
	OsShareAccess,
	OsShareRole,
} from "@tedix/api-contract/schemas/os-share-links";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import { OsWorkbookSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import type { OrganizationGuestProfileRow } from "@tedix/db/queries/organizations/records";
import {
	getOsGadget,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	getOsGadgetRevision,
	listOsGadgetRevisionsByIds,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { parseOutputContentWithImages } from "../services/os-output-assets";
import { readFullOutputRevision } from "../services/workspace-output-revisions";
import { getOsOutput } from "../services/workspace-output-storage-reads";
import { clientSharePlan, listClientShareFiles } from "./os-client-share";
import {
	appRunsForGuests,
	effectiveRole,
	guestReviewBatch,
} from "./os-share-guest-access";
import { sharedSheetContent } from "./os-share-sheet";
import {
	parseJson,
	workspaceShareableFiles,
} from "./os-share-workspace-summary";

export function shareEnvelope(link: OsShareLinkRow) {
	return {
		id: link.id,
		// Every link has one after the backfill migration; the viewer uses it to
		// move an old `#token` link to its permanent `/s/<id>` address.
		publicId: link.publicId ?? "",
		access: link.access,
		// Callers pass links `isActive` admitted, so never a chat link.
		resourceType: link.resourceType as OsShareLink["resourceType"],
		role: link.role,
		effectiveRole: effectiveRole(link),
		revisionMode: link.revisionMode,
		note: link.note,
		expiresAt: link.expiresAt,
		createdAt: link.createdAt,
		createdByKind: link.createdByKind,
		policyReason: link.policyReason,
		policyRestrictedAt: link.policyRestrictedAt,
	};
}

function exposedManifest(
	manifest: unknown,
	role: OsShareRole,
	includeDashboard = false,
) {
	if (!isRecord(manifest)) return null;
	if (role === "build") return manifest;
	const config =
		includeDashboard && manifest.entry === CATALOG_SURFACE_ENTRY
			? CatalogSurfaceConfigSchema.safeParse(manifest.config)
			: null;
	return {
		entry: typeof manifest.entry === "string" ? manifest.entry : "",
		...(config?.success ? { config: config.data } : {}),
		...(asRecord(manifest.navigation)?.workspaceDefault === true
			? { navigation: { workspaceDefault: true } }
			: {}),
	};
}

async function readGadget(
	db: DbQueryClient,
	link: OsShareLinkRow,
	role: OsShareRole,
) {
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	if (!gadget || gadget.status !== "active") return null;
	const revisionId =
		link.revisionMode === "pinned"
			? link.pinnedRevisionId
			: gadget.currentRevisionId;
	const revision = revisionId
		? await getOsGadgetRevision(db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (!revision || revision.gadgetId !== gadget.id) return null;
	const manifest = exposedManifest(
		parseJson(revision.manifest),
		role,
		link.access === "organization" && role === "use",
	);
	if (!manifest) return null;
	const savedSheets =
		link.revisionMode === "pinned" &&
		link.pinnedSnapshot &&
		link.access === "organization" &&
		role === "use" &&
		manifest.entry === CATALOG_SURFACE_ENTRY
			? CatalogSheetSnapshotSchema.safeParse(parseJson(link.pinnedSnapshot))
			: null;
	return {
		type: "gadget" as const,
		gadget: {
			id: gadget.id,
			workspaceId: gadget.workspaceId,
			name: gadget.name,
			description: gadget.description,
			createdByKind: gadget.createdByKind,
		},
		revision: {
			id: revision.id,
			revision: revision.revision,
			manifest,
			createdAt: revision.createdAt,
		},
		...(savedSheets?.success ? savedSheets.data : {}),
		openPath:
			role === "build"
				? `/canvas?workspace=${encodeURIComponent(gadget.workspaceId)}`
				: null,
	};
}

type WorkspaceSnapshot = {
	workspace: { name: string; [key: string]: unknown };
	gadgets: Array<{
		id: string;
		name: string;
		description: string | null;
		revision: null | {
			id: string;
			revision: number;
			manifest: unknown;
		};
	}>;
};

/**
 * A workspace as its link shows it: its apps, each saying whether it opens
 * for a visitor without an account, and, for a living link, the documents,
 * sheets and slides that hold no data from connected accounts. Connected
 * data sources are never listed. A pinned link froze its apps only.
 */
async function readWorkspace(
	db: DbQueryClient,
	link: OsShareLinkRow,
	role: OsShareRole,
) {
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: link.resourceId,
	});
	if (!workspace || workspace.status !== "active") return null;
	const scope = {
		organizationId: link.organizationId,
		workspaceId: workspace.id,
	};
	let snapshot: WorkspaceSnapshot;
	if (link.revisionMode === "pinned") {
		if (!link.pinnedSnapshot) return null;
		const parsed = parseJson(link.pinnedSnapshot) as WorkspaceSnapshot | null;
		if (
			!parsed ||
			!Array.isArray(parsed.gadgets) ||
			typeof parsed.workspace?.name !== "string" ||
			parsed.gadgets.some(
				(gadget) =>
					typeof gadget?.id !== "string" || typeof gadget.name !== "string",
			)
		)
			return null;
		snapshot = parsed;
	} else {
		const gadgets = await listOsGadgets(db, link.organizationId, {
			workspaceId: workspace.id,
			status: "active",
			limit: 200,
		});
		const revisions = await listOsGadgetRevisionsByIds(db, {
			organizationId: link.organizationId,
			revisionIds: gadgets.flatMap(({ currentRevisionId }) =>
				currentRevisionId ? [currentRevisionId] : [],
			),
		});
		snapshot = {
			workspace: {
				id: workspace.id,
				name: workspace.name,
				description: workspace.description,
				sourceBlueprintId: workspace.sourceBlueprintId,
				sourceBlueprintRevisionNumber: workspace.sourceBlueprintRevisionNumber,
				createdByKind: workspace.createdByKind,
			},
			gadgets: gadgets.map((gadget) => {
				const revision = revisions.get(gadget.currentRevisionId ?? "");
				return {
					id: gadget.id,
					name: gadget.name,
					description: gadget.description,
					revision: revision
						? {
								id: revision.id,
								revision: revision.revision,
								manifest: parseJson(revision.manifest),
							}
						: null,
				};
			}),
		};
	}
	const files =
		link.revisionMode === "pinned"
			? { files: [], hiddenCount: 0 }
			: await workspaceShareableFiles(db, scope);
	const gadgets = await Promise.all(
		snapshot.gadgets.map(async (gadget) => {
			const { revision } = gadget;
			const manifest = exposedManifest(revision?.manifest, role);
			return {
				...gadget,
				opensWithoutSignIn:
					role === "use" && revision && manifest
						? await appRunsForGuests(db, scope, revision.manifest)
						: false,
				revision: revision && manifest ? { ...revision, manifest } : null,
			};
		}),
	);
	return {
		type: "workspace" as const,
		workspace: snapshot.workspace,
		gadgets,
		files: files.files,
		hiddenFileCount: files.hiddenCount,
		openPath:
			role === "build"
				? `/canvas?workspace=${encodeURIComponent(workspace.id)}`
				: null,
	};
}

/**
 * A shared folder: its files and those in the folders inside it, in the shape
 * of a workspace without apps. Its workspace is never named.
 */
async function readFolder(db: DbQueryClient, link: OsShareLinkRow) {
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: link.resourceId,
	});
	if (!workspace || workspace.status !== "active" || !link.folderPath)
		return null;
	const { files, hiddenCount } = await workspaceShareableFiles(
		db,
		{ organizationId: link.organizationId, workspaceId: workspace.id },
		link.folderPath,
	);
	return {
		type: "workspace" as const,
		workspace: {
			id: workspace.id,
			name: outputFolderName(link.folderPath),
			description: null,
		},
		gadgets: [],
		files,
		hiddenFileCount: hiddenCount,
		openPath: null,
	};
}

async function readSelection(db: DbQueryClient, link: OsShareLinkRow) {
	const plan = clientSharePlan(link);
	if (!plan) return null;
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: link.resourceId,
	});
	if (workspace?.status !== "active") return null;
	const available = new Map(
		(
			await listClientShareFiles(
				db,
				{
					organizationId: link.organizationId,
					workspaceId: link.resourceId,
				},
				plan.files.map(({ id }) => id),
			)
		).map(({ id, revisionId }) => [id, revisionId]),
	);
	return {
		type: "workspace" as const,
		workspace: { id: link.id, name: plan.title, description: null },
		gadgets: [],
		files: plan.files
			.filter(({ id, revisionId }) => available.get(id) === revisionId)
			.map(({ revisionId: _revision, ...file }) => file),
		hiddenFileCount: 0,
		openPath: null,
	};
}

/**
 * Project freshly parsed content for a link without changing storage. A link
 * shows a document's text, not what people suggested to change in it, and a
 * public one no speaker notes.
 */
export function omitUnsharedContent(
	content: unknown,
	access: OsShareAccess,
	editable = false,
): void {
	if (!isRecord(content)) return;
	if (!editable && content.kind === "sheet" && content.workbook !== undefined) {
		const parsed = OsWorkbookSchema.safeParse(content.workbook);
		if (!parsed.success)
			throw new Error("Shared sheet has an invalid workbook");
		Object.assign(content, sharedSheetContent(parsed.data));
	}
	if (content.kind === "document") delete content.suggested;
	if (content.kind === "presentation" && access === "anyone_with_link") {
		// Both lists can contain notes, including in older outline-only saves.
		for (const slides of [content.slides, asRecord(content.deck)?.slides]) {
			if (!Array.isArray(slides)) continue;
			for (const slide of slides) {
				if (isRecord(slide)) delete slide.notes;
			}
		}
	}
}

export async function readSharedOutputContent(
	revision: Parameters<typeof parseOutputContentWithImages>[0],
	access: OsShareAccess,
	{ editable = false } = {},
) {
	const content = await parseOutputContentWithImages(revision);
	omitUnsharedContent(content, access, editable);
	return content;
}

/** Skip resending a body (including images) when the reader already has it. */
async function readOutput(
	db: DbQueryClient,
	link: OsShareLinkRow,
	knownRevisionId?: string,
) {
	const output = await getOsOutput(db, {
		organizationId: link.organizationId,
		outputId: link.resourceId,
	});
	if (!output || output.status !== "active") return null;
	const revisionId =
		link.revisionMode === "pinned"
			? link.pinnedRevisionId
			: output.currentRevisionId;
	// Straight from the workspace: the index by id follows a save a moment later.
	const revision = revisionId
		? await readFullOutputRevision(db, {
				organizationId: link.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId,
			})
		: null;
	if (!revision || revision.outputId !== output.id) return null;
	// Refresh cached content when the reader projection changes.
	const contentKey =
		output.kind === "sheet"
			? `shared-sheet-v2:${revision.id}`
			: link.access === "anyone_with_link" && output.kind === "presentation"
				? `public-slides-v1:${revision.id}`
				: undefined;
	return {
		type: "output" as const,
		output: {
			id: output.id,
			workspaceId: output.workspaceId,
			title: output.title,
			kind: output.kind,
			createdByKind: output.createdByKind,
		},
		revision: {
			id: revision.id,
			revision: revision.revision,
			...(contentKey ? { contentKey } : {}),
			...(knownRevisionId === (contentKey ?? revision.id)
				? { unchanged: true as const }
				: { content: await readSharedOutputContent(revision, link.access) }),
			createdAt: revision.createdAt,
		},
		openPath: null,
	};
}

export async function readOsSharedResource(
	db: DbQueryClient,
	link: OsShareLinkRow,
	knownRevisionId?: string,
) {
	const role = effectiveRole(link);
	if (link.resourceType === "output")
		return readOutput(db, link, knownRevisionId);
	if (link.resourceType === "gadget" && link.role === "viewer") {
		const batch = await guestReviewBatch(db, link);
		return batch
			? { type: "review" as const, title: batch.title, batchId: batch.id }
			: null;
	}
	if (link.resourceType === "gadget") return readGadget(db, link, role);
	if (link.resourceType === "folder") return readFolder(db, link);
	if (link.resourceType === "selection") return readSelection(db, link);
	return readWorkspace(db, link, role);
}

/**
 * The organization's own wording for the guest bar: only `share_*` keys of its
 * published copy overrides leave the record, so a guest never reads the rest
 * of the visitor configuration.
 */
export function guestCopyOverrides(
	translations: OrganizationGuestProfileRow["translations"],
): Record<string, Record<string, string>> {
	const copy: Record<string, Record<string, string>> = {};
	for (const [locale, entries] of Object.entries(translations ?? {})) {
		if (!entries || typeof entries !== "object") continue;
		for (const [key, value] of Object.entries(entries))
			if (key.startsWith("share_") && typeof value === "string")
				(copy[locale] ??= {})[key] = value;
	}
	return copy;
}
