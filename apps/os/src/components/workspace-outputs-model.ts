import { fileTypeOfKind, SAVED_AS_LABELS } from "@/components/outputs-labels";
import type {
	OsOutput,
	OsOutputKind,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import {
	isWorkspaceFileMediaKind,
	type WorkspaceUploadKind,
} from "@tedix/api-contract/schemas/workspace-files";
import type { CanvasDocSelection } from "@/lib/canvas-search";

const WORKSPACE_OUTPUTS_PANEL_KEY = "tedix-os:workspace-outputs-panel";
/**
 * Below this viewport width an expanded panel would leave the stage too
 * narrow, so a person who never chose starts with the rail.
 */
export const WORKSPACE_OUTPUTS_PANEL_ROOMY_MIN = 1200;

export function restoreWorkspaceOutputsPanelExpanded(
	storage: Pick<Storage, "getItem"> | null,
	viewportWidth: number,
): boolean {
	try {
		const stored = storage?.getItem(WORKSPACE_OUTPUTS_PANEL_KEY);
		if (stored === "expanded") return true;
		if (stored === "collapsed") return false;
	} catch {
		// Storage can be unavailable (private mode, blocked site data).
	}
	return viewportWidth >= WORKSPACE_OUTPUTS_PANEL_ROOMY_MIN;
}

export function persistWorkspaceOutputsPanelExpanded(
	storage: Pick<Storage, "setItem"> | null,
	expanded: boolean,
) {
	try {
		storage?.setItem(
			WORKSPACE_OUTPUTS_PANEL_KEY,
			expanded ? "expanded" : "collapsed",
		);
	} catch {
		// Remembering the panel is a convenience; the panel still works.
	}
}

export type WorkspaceOutputsPanelItem = {
	doc: CanvasDocSelection;
	key: string;
	title: string;
	kind: OsOutputKind | WorkspaceUploadKind | "app";
	mediaEditorId?: string;
	kindLabel: string;
	updatedAt: string;
	outputId?: string;
	currentRevisionId?: string | null;
	uploadedFile?: boolean;
	/** Files only: set while the file is pinned; pinned files lead their group. */
	pinnedAt?: string | null;
	/** Files only: the folder path holding the file; null or absent is the root. */
	folderPath?: string | null;
};

export type WorkspaceOutputsFolder = {
	path: string;
	/** Files in this folder and every subfolder. */
	count: number;
	items: WorkspaceOutputsPanelItem[];
	folders: WorkspaceOutputsFolder[];
};

/**
 * The Files tree. A path such as `Checks/CSV` also yields its parent
 * `Checks`, even when no file sits directly in it. Files keep the order they
 * arrive in (pinned first, then newest); folders sort by name.
 */
export function workspaceOutputsTree(
	items: readonly WorkspaceOutputsPanelItem[],
): {
	items: WorkspaceOutputsPanelItem[];
	folders: WorkspaceOutputsFolder[];
} {
	const root = {
		items: [] as WorkspaceOutputsPanelItem[],
		folders: [] as WorkspaceOutputsFolder[],
	};
	const byPath = new Map<string, WorkspaceOutputsFolder>();
	const folderFor = (path: string): WorkspaceOutputsFolder => {
		const existing = byPath.get(path);
		if (existing) return existing;
		const folder: WorkspaceOutputsFolder = {
			path,
			count: 0,
			items: [],
			folders: [],
		};
		byPath.set(path, folder);
		const cut = path.lastIndexOf("/");
		(cut < 0 ? root.folders : folderFor(path.slice(0, cut)).folders).push(
			folder,
		);
		return folder;
	};
	for (const item of items) {
		if (!item.folderPath) {
			root.items.push(item);
			continue;
		}
		folderFor(item.folderPath).items.push(item);
		for (let path = item.folderPath; ;) {
			byPath.get(path)!.count += 1;
			const cut = path.lastIndexOf("/");
			if (cut < 0) break;
			path = path.slice(0, cut);
		}
	}
	const sortFolders = (folders: WorkspaceOutputsFolder[]) => {
		folders.sort((a, b) => a.path.localeCompare(b.path));
		for (const folder of folders) sortFolders(folder.folders);
	};
	sortFolders(root.folders);
	return root;
}

export const WORKSPACE_FILES_PAGE_SIZE = 25;

export function workspaceFilesPage(
	items: readonly WorkspaceOutputsPanelItem[],
	requestedPage: number,
) {
	const last = Math.max(
		0,
		Math.ceil(items.length / WORKSPACE_FILES_PAGE_SIZE) - 1,
	);
	const page = Math.min(requestedPage, last);
	const start = page * WORKSPACE_FILES_PAGE_SIZE;
	return {
		page,
		last,
		start,
		items: items.slice(start, start + WORKSPACE_FILES_PAGE_SIZE),
	};
}

/** Files in the same order as the visible rows, for range and bulk selection. */
export function visibleWorkspaceOutputs(
	tree: ReturnType<typeof workspaceOutputsTree>,
	open: ReadonlySet<string>,
	pageItems: (
		items: WorkspaceOutputsPanelItem[],
		path: string,
	) => WorkspaceOutputsPanelItem[],
): WorkspaceOutputsPanelItem[] {
	const walk = (folder: WorkspaceOutputsFolder): WorkspaceOutputsPanelItem[] =>
		open.has(folder.path)
			? [
					...folder.folders.flatMap(walk),
					...pageItems(folder.items, folder.path),
				]
			: [];
	return [...tree.folders.flatMap(walk), ...pageItems(tree.items, "")];
}

const openFoldersKey = (workspaceId: string) =>
	`tedix-os:workspace-folders-open:${workspaceId}`;

export function restoreOpenFolders(
	storage: Pick<Storage, "getItem"> | null,
	workspaceId: string,
): Set<string> {
	try {
		const stored = JSON.parse(
			storage?.getItem(openFoldersKey(workspaceId)) ?? "[]",
		);
		if (Array.isArray(stored))
			return new Set(stored.filter((path) => typeof path === "string"));
	} catch {
		// Storage can be unavailable. Start with folders closed.
	}
	return new Set();
}

export function persistOpenFolders(
	storage: Pick<Storage, "setItem"> | null,
	workspaceId: string,
	open: ReadonlySet<string>,
) {
	try {
		storage?.setItem(openFoldersKey(workspaceId), JSON.stringify([...open]));
	} catch {
		// Remembering open folders is a convenience.
	}
}

export function browserStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/**
 * A bound file and its editor appear once. Other apps lead the active files;
 * archived outputs stay in the Resources library.
 */
export function workspaceOutputsPanelItems(
	outputs: readonly Pick<
		OsOutput,
		| "id"
		| "title"
		| "kind"
		| "status"
		| "updatedAt"
		| "pinnedAt"
		| "folderPath"
		| "savedAs"
		| "currentRevisionId"
	>[],
	gadgets: readonly Pick<OsGadget, "id" | "name" | "updatedAt">[],
	editors: ReadonlyMap<string, string> = new Map(),
	uploads: ReadonlyMap<string, WorkspaceUploadKind> = new Map(),
): WorkspaceOutputsPanelItem[] {
	const byNewest = <T extends { updatedAt: string }>(a: T, b: T) =>
		Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
	const boundGadgets = new Set(
		outputs
			.filter((output) => output.status === "active")
			.map((output) => editors.get(output.id))
			.filter(Boolean),
	);
	const apps = [...gadgets]
		.filter((gadget) => !boundGadgets.has(gadget.id))
		.sort(byNewest)
		.map((gadget): WorkspaceOutputsPanelItem => ({
			doc: { type: "gadget", id: gadget.id },
			key: `gadget:${gadget.id}`,
			title: gadget.name,
			kind: "app",
			kindLabel: "App",
			updatedAt: gadget.updatedAt,
		}));
	const files = outputs
		.filter((output) => output.status === "active")
		.sort(
			(a, b) =>
				Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
				byNewest(a, b),
		)
		.map((output): WorkspaceOutputsPanelItem => {
			const uploadKind = uploads.get(output.id);
			const kind = uploadKind ?? output.kind;
			const opensInMediaViewer = isWorkspaceFileMediaKind(uploadKind);
			const editorId = editors.get(output.id);
			return {
				doc:
					editorId && !opensInMediaViewer
						? { type: "gadget", id: editorId }
						: { type: "output", id: output.id },
				key: `output:${output.id}`,
				outputId: output.id,
				currentRevisionId: output.currentRevisionId,
				uploadedFile: uploadKind !== undefined,
				pinnedAt: output.pinnedAt,
				folderPath: output.folderPath,
				title: output.title,
				kind,
				mediaEditorId: opensInMediaViewer ? editorId : undefined,
				kindLabel:
					!uploadKind && output.savedAs
						? SAVED_AS_LABELS[output.savedAs]
						: fileTypeOfKind(kind).label,
				updatedAt: output.updatedAt,
			};
		});
	return [...apps, ...files];
}

export function isWorkspaceOutputsItemSelected(
	item: WorkspaceOutputsPanelItem,
	selectedDoc: CanvasDocSelection | null,
): boolean {
	if (!selectedDoc) return false;
	if (item.doc.type === "gadget") {
		if (selectedDoc.type === "output" && item.outputId === selectedDoc.id)
			return true;
		return selectedDoc.type === "gadget"
			? selectedDoc.id === item.doc.id
			: selectedDoc.linkedGadgetId === item.doc.id;
	}
	if (item.mediaEditorId) {
		if (selectedDoc.type === "gadget")
			return selectedDoc.id === item.mediaEditorId;
		if (selectedDoc.linkedGadgetId === item.mediaEditorId)
			return selectedDoc.id === item.outputId;
	}
	// An app's linked output belongs to the app row, not this one.
	return (
		selectedDoc.type === "output" &&
		selectedDoc.id === item.doc.id &&
		!selectedDoc.linkedGadgetId
	);
}
