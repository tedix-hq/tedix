/** What a workspace share link shows and leaves out, as the Share dialog summarizes it. */

import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { isInOutputFolder } from "@tedix/api-contract/utils/os-output-folder";
import { listOsGadgetRevisionsByIds } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsGadgets } from "@tedix/db/queries/os-workspaces/gadgets";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type { DbQueryClient } from "@tedix/db/query-client";
import { listWorkspaceOutputSummaries } from "../services/workspace-output-storage-reads";
import {
	appRunsForGuests,
	grantedSlotResources,
	readOutputSources,
	type WorkspaceScope,
} from "./os-share-guest-access";

/**
 * The documents, sheets and slides of a workspace a link may show: active
 * Outputs that hold no data from connected accounts. `hiddenCount` counts the
 * rest, so the page and the Share dialog can say something is left out, and
 * `hiddenSources` lists what each of those was made from. With `folderPath`,
 * only that folder and the folders inside it count.
 */
export async function workspaceShareableFiles(
	db: DbQueryClient,
	scope: WorkspaceScope,
	folderPath?: string,
) {
	const outputs = (
		await listWorkspaceOutputSummaries(db, scope, {
			status: "active",
			includeSources: true,
		})
	).filter(
		(file) =>
			folderPath === undefined || isInOutputFolder(file.folderPath, folderPath),
	);
	const files = [];
	const hiddenSources = [];
	for (const { accessEnvelope, folderPath: _path, ...file } of outputs) {
		const sources = readOutputSources(accessEnvelope);
		if (sources?.length === 0) files.push(file);
		else if (sources?.length) hiddenSources.push(sources);
	}
	return {
		files,
		hiddenCount: outputs.length - files.length,
		hiddenSources,
	};
}

/** One connected account or item the workspace's files and apps draw on. */
export type WorkspaceConnectedSource = {
	id: string;
	name: string | null;
	providerId: string;
	personal: boolean;
	files: number;
	apps: number;
};

/**
 * What the Share dialog says before a workspace is shared. `guestLimits` is
 * what an "Anyone with the link" link leaves out: files holding data from
 * connected accounts, and apps that need a signed-in person to open.
 * `connectedData` is the connected data those files were made from and the
 * apps may reach, so the person sharing knows what is involved.
 */
export async function workspaceShareSummary(
	db: DbQueryClient,
	scope: WorkspaceScope,
): Promise<{
	guestLimits: { hiddenFiles: number; appsNeedingSignIn: number };
	connectedData: WorkspaceConnectedSource[];
}> {
	const [{ hiddenCount, hiddenSources }, gadgets] = await Promise.all([
		workspaceShareableFiles(db, scope),
		listOsGadgets(db, scope.organizationId, {
			workspaceId: scope.workspaceId,
			status: "active",
			limit: 200,
		}),
	]);
	const sourceIds = [
		...new Set(
			hiddenSources.flat().map((source) => source.workspaceResourceId),
		),
	];
	const names = new Map(
		(sourceIds.length
			? await listOsWorkspaceResources(db, {
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					status: "active",
					ids: sourceIds,
					limit: 500,
				})
			: []
		).map((row) => [row.id, row.name]),
	);
	const connected = new Map<string, WorkspaceConnectedSource>();
	const count = (
		source: Omit<WorkspaceConnectedSource, "files" | "apps">,
		kind: "files" | "apps",
	) => {
		// Tedix's own files and skills are not a connected account.
		if (source.providerId === "tedix") return;
		const entry = connected.get(source.id) ?? {
			...source,
			files: 0,
			apps: 0,
		};
		entry[kind] += 1;
		connected.set(source.id, entry);
	};
	for (const sources of hiddenSources) {
		// A file counts once per source, however many times it read it.
		const once = new Map(
			sources.map((source) => [source.workspaceResourceId, source]),
		);
		for (const [id, source] of once)
			count(
				{
					id,
					name: names.get(id) ?? null,
					providerId: source.providerId,
					personal: source.connectionScope === "user",
				},
				"files",
			);
	}
	const revisions = await listOsGadgetRevisionsByIds(db, {
		organizationId: scope.organizationId,
		revisionIds: gadgets.flatMap(({ currentRevisionId }) =>
			currentRevisionId ? [currentRevisionId] : [],
		),
	});
	const runs = await Promise.all(
		gadgets.map(async (gadget) => {
			const revision = revisions.get(gadget.currentRevisionId ?? "");
			if (!revision) return false;
			const manifest = parseJson(revision.manifest);
			const parsed = OsGadgetManifestSchema.safeParse(manifest);
			const resources = await grantedSlotResources(
				db,
				scope,
				parsed.data?.resourceGrants ?? [],
			);
			for (const row of resources)
				count(
					{
						id: row.id,
						name: row.name,
						providerId: row.providerId,
						personal: row.connectionScope === "user",
					},
					"apps",
				);
			return appRunsForGuests(db, scope, manifest, resources);
		}),
	);
	return {
		guestLimits: {
			hiddenFiles: hiddenCount,
			appsNeedingSignIn: runs.filter((runs) => !runs).length,
		},
		connectedData: [...connected.values()].sort((a, b) =>
			(a.name ?? a.providerId).localeCompare(b.name ?? b.providerId),
		),
	};
}

export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}
