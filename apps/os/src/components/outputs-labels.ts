import { germanCopy } from "@/shared/os-copy-de";
import { formatCount } from "@/lib/format";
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
	if (kind === "all") return germanCopy("All", "Alle");
	if (kind === "app") return "Apps";
	if (kind === "archived") return germanCopy("Archived", "Archiviert");
	if (kind === "presentation") return germanCopy("Slides", "Präsentationen");
	if (kind === "video") return "Videos";
	if (kind === "pdf") return "PDFs";
	if (kind === "image") return germanCopy("Images", "Bilder");
	if (kind === "audio") return "Audio";
	return kind === "document"
		? germanCopy("Documents", "Dokumente")
		: germanCopy("Sheets", "Tabellen");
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
export const SAVED_AS_LABELS = {
	get look() {
		return germanCopy("Look", "Design");
	},
	get template() {
		return germanCopy("Template", "Vorlage");
	},
} as const;

export function fileTypeOfKind(kind: OsOutputKind | WorkspaceUploadKind) {
	if (kind === "document")
		return { label: germanCopy("Doc", "Dokument"), icon: FileText };
	if (kind === "sheet")
		return { label: germanCopy("Sheet", "Tabelle"), icon: TableIcon };
	if (kind === "presentation")
		return {
			label: germanCopy("Slides", "Präsentationen"),
			icon: PresentationChart,
		};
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
	if (item.scope === "mine")
		return germanCopy("Created by you", "Von dir erstellt");
	if (item.creatorName)
		return germanCopy(
			`Created by ${item.creatorName}`,
			`Erstellt von ${item.creatorName}`,
		);
	if (item.output.createdByKind === "tedi")
		return germanCopy("Shared by a tedi", "Von einem Tedi geteilt");
	if (item.output.createdByKind === "external_agent")
		return germanCopy("Shared by an agent", "Von einem Agenten geteilt");
	if (item.output.createdByKind === "service")
		return germanCopy("Shared by automation", "Automatisch geteilt");
	return germanCopy("Shared by a teammate", "Von einem Teammitglied geteilt");
}

export function byArchiveTime(a: OsOutputLibraryItem, b: OsOutputLibraryItem) {
	return (
		(b.archivedAt ?? "").localeCompare(a.archivedAt ?? "") ||
		b.output.updatedAt.localeCompare(a.output.updatedAt) ||
		b.output.id.localeCompare(a.output.id)
	);
}

export function workspaceLabel(item: OsOutputLibraryItem): string {
	if (!item.workspace)
		return germanCopy("Organization output", "Organisationsdatei");
	const location = fileLocationLabel(
		item.workspace.name,
		item.output.folderPath,
	);
	return item.workspace.status === "archived"
		? `${location} · ${germanCopy("Archived workspace", "Archivierter Arbeitsbereich")}`
		: location;
}

export function fileLocationLabel(
	workspaceName: string,
	folderPath?: string | null,
) {
	return folderPath ? `${workspaceName} · ${folderPath}` : workspaceName;
}

export function outputMetric(preview: OsOutputLibraryPreview): string {
	if (preview.kind === "metadata")
		return germanCopy("Open to view content", "Öffnen, um den Inhalt zu sehen");
	if (preview.kind === "unavailable")
		return germanCopy(
			"Source access unavailable",
			"Zugriff auf die Quelle nicht verfügbar",
		);
	if (preview.kind === "document")
		return germanCopy(
			`${preview.blockCount} ${preview.blockCount === 1 ? "block" : "blocks"}`,
			`${formatCount(preview.blockCount)} ${preview.blockCount === 1 ? "Block" : "Blöcke"}`,
		);
	if (preview.kind === "sheet") {
		const { rowCount, sheetCount } = preview;
		return germanCopy(
			`${rowCount} rows · ${sheetCount} ${sheetCount === 1 ? "sheet" : "sheets"}`,
			`${formatCount(rowCount)} ${rowCount === 1 ? "Zeile" : "Zeilen"} · ${formatCount(sheetCount)} ${sheetCount === 1 ? "Tabellenblatt" : "Tabellenblätter"}`,
		);
	}
	if (preview.kind === "video") return germanCopy("MP4 video", "MP4-Video");
	return germanCopy(
		`${preview.slideCount} ${preview.slideCount === 1 ? "slide" : "slides"}`,
		`${formatCount(preview.slideCount)} ${preview.slideCount === 1 ? "Folie" : "Folien"}`,
	);
}
