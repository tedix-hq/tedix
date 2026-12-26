import type { OsOutputLibraryPreview } from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";

/** The type tabs, then Archived: every archived output, whatever its type. */
export const KIND_FILTERS = [
	"all",
	"document",
	"sheet",
	"presentation",
	"video",
	"app",
	"archived",
] as const;
export type KindFilter = (typeof KIND_FILTERS)[number];

export type Layout = "grid" | "list";
const LAYOUT_STORAGE_KEY = "tedix:outputs:layout:v1";

export function kindLabel(kind: KindFilter): string {
	if (kind === "all") return "All";
	if (kind === "app") return "Apps";
	if (kind === "archived") return "Archived";
	if (kind === "presentation") return "Slides";
	if (kind === "video") return "Videos";
	return kind === "document" ? "Documents" : "Sheets";
}

/** One file's type, for its row; the tabs use the plural `kindLabel`. */
export function kindName(kind: OsOutputLibraryItem["output"]["kind"]): string {
	if (kind === "document") return "Document";
	if (kind === "sheet") return "Sheet";
	return kind === "video" ? "Video" : "Slides";
}

export function initialLayout(): Layout {
	if (typeof window === "undefined") return "grid";
	try {
		return window.localStorage?.getItem(LAYOUT_STORAGE_KEY) === "list"
			? "list"
			: "grid";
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
	if (item.output.createdByKind === "tedi") return "Shared by a tedi";
	if (item.output.createdByKind === "external_agent")
		return "Shared by an agent";
	if (item.output.createdByKind === "service") return "Shared by automation";
	return "Shared by a teammate";
}

export function workspaceLabel(item: OsOutputLibraryItem): string {
	if (!item.workspace) return "Organization output";
	return item.workspace.status === "archived"
		? `${item.workspace.name} · Archived workspace`
		: item.workspace.name;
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
