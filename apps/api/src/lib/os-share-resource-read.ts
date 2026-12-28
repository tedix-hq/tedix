import type { OsShareResourceType } from "@tedix/api-contract/schemas/os-share-links";
/** The resource a Tedix OS share link shows: its output, app or workspace. */

import type { OsShareRole } from "@tedix/api-contract/schemas/os-share-links";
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
import { appRunsForGuests, effectiveRole } from "./os-share-guest-access";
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
		resourceType: link.resourceType as OsShareResourceType,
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

function exposedManifest(manifest: unknown, role: OsShareRole) {
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
		return null;
	if (role === "build") return manifest;
	const parsed = manifest as {
		entry?: unknown;
		navigation?: { workspaceDefault?: unknown };
	};
	return {
		entry: typeof parsed.entry === "string" ? parsed.entry : "",
		...(parsed.navigation?.workspaceDefault === true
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
	const manifest = exposedManifest(parseJson(revision.manifest), role);
	if (!manifest) return null;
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
 * `knownRevisionId` is the revision an open page already shows: when it is
 * still the one the link opens, its body (with every embedded image) is not
 * read and sent again; the answer says `unchanged` instead.
 */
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
	const revision = revisionId
		? await readFullOutputRevision(db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (!revision || revision.outputId !== output.id) return null;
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
			...(knownRevisionId === revision.id
				? { unchanged: true as const }
				: { content: await parseOutputContentWithImages(revision) }),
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
	if (link.resourceType === "gadget") return readGadget(db, link, role);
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
