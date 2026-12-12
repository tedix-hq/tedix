import {
	isWorkspaceFileMediaKind,
	type WorkspaceUploadKind,
	type WorkspaceFileMediaKind,
} from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadKind } from "@tedix/api-contract/utils/workspace-file-text";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";

type EditorResource = Pick<
	OsWorkspaceResource,
	"providerId" | "resourceType" | "providerResourceId" | "metadata"
> & { status?: string };

export function workspaceUploadedFiles(
	resources: readonly Pick<
		OsWorkspaceResource,
		"providerId" | "resourceType" | "providerResourceId" | "metadata" | "name"
	>[],
	library: readonly (Pick<OsOutputLibraryItem, "fileKind" | "fileMediaKind"> & {
		output: Pick<OsOutputLibraryItem["output"], "id">;
	})[] = [],
) {
	const files = new Map<string, WorkspaceUploadKind>();
	for (const row of resources) {
		if (row.providerId !== "tedix" || row.resourceType !== "file") continue;
		files.set(
			row.providerResourceId,
			workspaceUploadKind(row.metadata.mimeType, row.name),
		);
	}
	for (const item of library) {
		const kind = item.fileKind ?? item.fileMediaKind;
		if (kind) files.set(item.output.id, kind);
	}
	return files;
}

export function workspaceMediaFiles(
	uploads: ReadonlyMap<string, WorkspaceUploadKind>,
) {
	const media = new Map<string, WorkspaceFileMediaKind>();
	for (const [id, kind] of uploads)
		if (isWorkspaceFileMediaKind(kind)) media.set(id, kind);
	return media;
}

/** Navigation hints never grant access; only apps in this workspace can match. */
export function workspaceOutputEditors(
	resources: readonly EditorResource[],
	gadgets: readonly { id: string; status?: string }[],
): Map<string, string> {
	const active = new Set(
		gadgets.filter((row) => row.status !== "archived").map((row) => row.id),
	);
	const editors = new Map<string, string>();
	for (const row of resources) {
		const gadgetId = row.metadata.gadgetId;
		if (
			row.providerId === "tedix" &&
			row.resourceType === "output" &&
			(row.status === undefined || row.status === "active") &&
			typeof gadgetId === "string" &&
			active.has(gadgetId)
		)
			editors.set(row.providerResourceId, gadgetId);
	}
	return editors;
}

/** File editors follow the bound file's title while app names identify standalone apps. */
export function workspaceAppTitles<App extends { id: string; name: string }>(
	apps: readonly App[],
	outputs: readonly { id: string; title: string }[],
	editors: ReadonlyMap<string, string>,
): App[] {
	const titles = new Map<string, string>();
	for (const output of outputs) {
		const appId = editors.get(output.id);
		if (appId) titles.set(appId, output.title);
	}
	return apps.map((app) => {
		const name = titles.get(app.id);
		return name === undefined ? app : { ...app, name };
	});
}
