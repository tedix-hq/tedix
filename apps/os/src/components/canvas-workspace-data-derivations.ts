import type { CanvasWorkpieceSelection } from "@/lib/canvas-search";
import type {
	OsGadget,
	OsGadgetManifest,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	GADGET_STATE_READ,
	GADGET_STATE_WRITE,
} from "@tedix/api-contract/schemas/os-gadget-state";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";

type RepositoryWorkResult =
	| { isSuccess: false }
	| {
			isSuccess: true;
			data: {
				workItem: {
					id: string;
					title: string;
					provenance?: { workspaceId?: string | null } | null;
				};
			};
	  };

export function deriveRepositoryTitles(
	workspaceId: string | null,
	repositoryWork: readonly RepositoryWorkResult[],
) {
	const titles = new Map<string, string>();
	for (const query of repositoryWork) {
		if (query.isSuccess) {
			const work = query.data.workItem;
			if (work.provenance?.workspaceId === workspaceId) {
				titles.set(work.id, work.title);
			}
		}
	}
	return titles;
}

export function deriveWorkspaceDefaultApp(
	appNavigation: readonly {
		data?: {
			gadget: Pick<OsGadget, "id">;
			currentRevision?: Pick<OsGadgetRevision, "manifest"> | null;
		};
		isPending: boolean;
		fetchStatus: string;
	}[],
) {
	const preferredAppId = appNavigation.find(
		(app) => app.data?.currentRevision?.manifest.navigation?.workspaceDefault,
	)?.data?.gadget.id;
	const appNavigationPending = appNavigation.some(
		(app) => app.isPending && app.fetchStatus !== "idle",
	);
	return { preferredAppId, appNavigationPending };
}

export function excludeMediaFileEditors(
	linkedOutputEditors: ReadonlyMap<string, string>,
	mediaFiles: ReadonlyMap<string, unknown>,
) {
	const editors = new Map(linkedOutputEditors);
	for (const id of mediaFiles.keys()) editors.delete(id);
	return editors;
}

export function selectedWorkspaceAppId(
	selectedDoc: CanvasWorkpieceSelection | null,
) {
	if (selectedDoc?.type === "gadget") return selectedDoc.id;
	if (selectedDoc?.type === "output") return selectedDoc.linkedGadgetId;
	return undefined;
}

export function deriveOpeningEditor(
	selectedDoc: CanvasWorkpieceSelection | null,
	selectedAppId: string | undefined,
	outputEditors: ReadonlyMap<string, string>,
	gadgets: readonly Pick<OsGadget, "id" | "currentRevisionId">[] | undefined,
) {
	const openingEditorId =
		selectedDoc?.type === "output"
			? outputEditors.get(selectedDoc.id)
			: selectedAppId;
	const openingOutputId = [...outputEditors].find(
		([, editor]) => editor === openingEditorId,
	)?.[0];
	const openingRevisionId = gadgets?.find(
		(item) => item.id === openingEditorId,
	)?.currentRevisionId;
	return { openingEditorId, openingOutputId, openingRevisionId };
}

export function deriveSelectedAppCapabilities(
	selectedDoc: CanvasWorkpieceSelection | null,
	manifest: OsGadgetManifest | undefined,
) {
	const isGadget = selectedDoc?.type === "gadget";
	const selectedIsRuntimeApp =
		isGadget && isAppRuntimeManifest(manifest ?? null);
	const selectedSavesAppState =
		isGadget &&
		(manifest?.capabilities.some(
			(capability) =>
				capability === GADGET_STATE_READ || capability === GADGET_STATE_WRITE,
		) ??
			false);
	return { selectedIsRuntimeApp, selectedSavesAppState };
}

export function deriveSelectedOutput(
	selectedDoc: CanvasWorkpieceSelection | null,
	outputs: readonly OsOutput[] | undefined,
	outputLibrary: readonly OsOutputLibraryItem[] | undefined,
) {
	if (selectedDoc?.type !== "output") {
		return { selectedOutput: null, selectedOutputKind: null };
	}
	const workspaceOutput = outputs?.find(
		(output) => output.id === selectedDoc.id,
	);
	const libraryOutput =
		workspaceOutput?.kind == null
			? outputLibrary?.find((item) => item.output.id === selectedDoc.id)?.output
			: undefined;
	return {
		selectedOutput: workspaceOutput ?? libraryOutput,
		selectedOutputKind: workspaceOutput?.kind ?? libraryOutput?.kind,
	};
}
