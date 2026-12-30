import type {
	OsOutputKind,
	OsOutputLibraryPreview,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import {
	FileText,
	PresentationChart,
	Table as TableIcon,
} from "@phosphor-icons/react";
import type { WorkspaceUploadKind } from "@tedix/api-contract/schemas/workspace-files";
import { WORKSPACE_UPLOAD_TYPES } from "@/components/output-workshop";

/** The type tabs, then Archived: every archived output, whatever its type. */
export const KIND_FILTERS = [
	"all",
	"document",
	"sheet",
	"presentation",
	"pdf",
	"image",
	"video",
	"audio",
	"app",
	"archived",
] as const;
export type KindFilter = (typeof KIND_FILTERS)[number];

/** Types only uploads have. Their tabs appear once there is such a file. */
export const UPLOAD_ONLY_FILTERS: readonly KindFilter[] = [
	"pdf",
	"image",
	"video",
	"audio",
];

export type FileSort = "updated" | "title";

export type Layout = "grid" | "list";
const LAYOUT_STORAGE_KEY = "tedix:outputs:layout:v1";

export function kindLabel(kind: KindFilter): string {
	if (kind === "all") return "All";
	if (kind === "app") return "Apps";
	if (kind === "archived") return "Archived";
	if (kind === "presentation") return "Slides";
	if (kind === "video") return "Videos";
	if (kind === "pdf") return "PDFs";
	if (kind === "image") return "Images";
	if (kind === "audio") return "Audio";
	return kind === "document" ? "Documents" : "Sheets";
}

/** The tab a file belongs to. An upload is saved as a document, whatever it is. */
export function fileTab(
	item: Pick<OsOutputLibraryItem, "fileKind"> & {
		output: Pick<OsOutputLibraryItem["output"], "kind">;
	},
): KindFilter {
	switch (item.fileKind) {
		case "pdf":
		case "image":
		case "video":
		case "audio":
			return item.fileKind;
		case "csv":
		case "tsv":
		case "xlsx":
			return "sheet";
		case "pptx":
			return "presentation";
		default:
			return item.output.kind;
	}
}

/** One file's own type; the tabs use the plural `kindLabel`. */
export function fileType(item: OsOutputLibraryItem) {
	return fileTypeOfKind(item.fileKind ?? item.output.kind);
}

/** A document kept to make others from says so in its workspace's lists. */
export const SAVED_AS_LABELS = { look: "Look", template: "Template" } as const;

export function fileTypeOfKind(kind: OsOutputKind | WorkspaceUploadKind) {
	if (kind === "document") return { label: "Doc", icon: FileText };
	if (kind === "sheet") return { label: "Sheet", icon: TableIcon };
	if (kind === "presentation")
		return { label: "Slides", icon: PresentationChart };
	return WORKSPACE_UPLOAD_TYPES[kind];
}

export function initialLayout(): Layout {
	if (typeof window === "undefined") return "grid";
	try {
		const chosen = window.localStorage?.getItem(LAYOUT_STORAGE_KEY);
		if (chosen === "list" || chosen === "grid") return chosen;
		// A preview card fills a phone's screen; a list shows what is there.
		return window.matchMedia?.("(max-width: 639px)").matches ? "list" : "grid";
	} catch {
		return "grid";
	}
}

export function persistLayout(layout: Layout): void {
	try {
		window.localStorage?.setItem(LAYOUT_STORAGE_KEY, layout);
	} catch {
		// Storage can be disabled by privacy settings; layout still works in-memory.
	}
}

export function creatorLabel(item: OsOutputLibraryItem): string {
	if (item.scope === "mine") return "Created by you";
	if (item.creatorName) return `Created by ${item.creatorName}`;
	if (item.output.createdByKind === "tedi") return "Shared by a tedi";
	if (item.output.createdByKind === "external_agent")
		return "Shared by an agent";
	if (item.output.createdByKind === "service") return "Shared by automation";
	return "Shared by a teammate";
}

export function byArchiveTime(a: OsOutputLibraryItem, b: OsOutputLibraryItem) {
	return (
		(b.archivedAt ?? "").localeCompare(a.archivedAt ?? "") ||
		b.output.updatedAt.localeCompare(a.output.updatedAt) ||
		b.output.id.localeCompare(a.output.id)
	);
}

export function workspaceLabel(item: OsOutputLibraryItem): string {
	if (!item.workspace) return "Organization output";
	const location = fileLocationLabel(
		item.workspace.name,
		item.output.folderPath,
	);
	return item.workspace.status === "archived"
		? `${location} · Archived workspace`
		: location;
}

export function fileLocationLabel(
	workspaceName: string,
	folderPath?: string | null,
) {
	return folderPath ? `${workspaceName} · ${folderPath}` : workspaceName;
}

export function outputMetric(preview: OsOutputLibraryPreview): string {
	if (preview.kind === "metadata") return "Open to view content";
	if (preview.kind === "unavailable") return "Source access unavailable";
	if (preview.kind === "document")
		return `${preview.blockCount} ${preview.blockCount === 1 ? "block" : "blocks"}`;
	if (preview.kind === "sheet")
		return `${preview.rowCount} rows · ${preview.sheetCount} ${preview.sheetCount === 1 ? "sheet" : "sheets"}`;
	if (preview.kind === "video") return "MP4 video";
	return `${preview.slideCount} ${preview.slideCount === 1 ? "slide" : "slides"}`;
}
