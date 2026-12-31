import { germanCopy } from "@/shared/os-copy-de";
import {
	File,
	FileCsv,
	FileDoc,
	FileJs,
	FilePdf,
	FilePpt,
	FileText,
	FileXls,
	Image,
	MarkdownLogo,
	MonitorPlay,
	MusicNotes,
	PresentationChart,
	Table,
} from "@phosphor-icons/react";
import type {
	WorkspaceFileMediaKind,
	WorkspaceUploadKind,
} from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadKind } from "@tedix/api-contract/utils/workspace-file-text";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export const WORKSPACE_MEDIA_TYPES = {
	image: { label: "Image", icon: Image },
	video: { label: "Video", icon: MonitorPlay },
	audio: { label: "Audio", icon: MusicNotes },
	pdf: { label: "PDF", icon: FilePdf },
} satisfies Record<
	WorkspaceFileMediaKind,
	{ label: string; icon: typeof Image }
>;

export const WORKSPACE_UPLOAD_TYPES = {
	...WORKSPACE_MEDIA_TYPES,
	text: { label: "Text", icon: FileText },
	markdown: { label: "Markdown", icon: MarkdownLogo },
	json: { label: "JSON", icon: FileJs },
	csv: { label: "CSV", icon: FileCsv },
	tsv: { label: "TSV", icon: FileCsv },
	xlsx: { label: "Excel", icon: FileXls },
	docx: { label: "Word", icon: FileDoc },
	pptx: { label: "PowerPoint", icon: FilePpt },
	file: {
		get label() {
			return germanCopy("File", "Datei");
		},
		icon: File,
	},
} satisfies Record<WorkspaceUploadKind, { label: string; icon: typeof Image }>;

export const OUTPUT_KIND_ICONS: Record<OsOutputKind, typeof FileText> = {
	document: FileText,
	sheet: Table,
	presentation: PresentationChart,
	video: MonitorPlay,
};

/** A listed file's icon: by its name's ending, then by its kind. */
export function fileIcon(title: string, kind: OsOutputKind) {
	if (/\.pdf$/i.test(title)) return WORKSPACE_UPLOAD_TYPES.pdf.icon;
	if (/\.(png|jpe?g|gif|webp|svg|avif|heic)$/i.test(title))
		return WORKSPACE_UPLOAD_TYPES.image.icon;
	const upload = workspaceUploadKind("application/octet-stream", title);
	return upload === "file"
		? OUTPUT_KIND_ICONS[kind]
		: WORKSPACE_UPLOAD_TYPES[upload].icon;
}

export function ChatFileIcon({ title }: { title: string }) {
	const Icon = fileIcon(title, "document");
	return <Icon size={14} className="shrink-0" aria-hidden />;
}

function outputWorkshopKindLabel(
	kind: OsOutputKind | WorkspaceFileMediaKind | null | undefined,
) {
	if (kind === "document") return germanCopy("Doc", "Dokument");
	if (kind === "sheet") return germanCopy("Sheet", "Tabelle");
	if (kind === "presentation") return germanCopy("Slides", "Präsentationen");
	return (
		(kind && WORKSPACE_MEDIA_TYPES[kind]?.label) ||
		germanCopy("Workpiece", "Arbeitsdatei")
	);
}

function OutputWorkshopCommandBar({
	className,
	...props
}: ComponentProps<"header">) {
	return (
		<header
			data-slot="output-workshop-command-bar"
			className={cn("output-workshop-command-bar", className)}
			{...props}
		/>
	);
}

function OutputWorkshopIdentity({
	className,
	...props
}: ComponentProps<"div">) {
	return (
		<div
			data-slot="output-workshop-identity"
			className={cn("output-workshop-identity", className)}
			{...props}
		/>
	);
}

function OutputWorkshopStatus({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="output-workshop-status"
			className={cn("output-workshop-status", className)}
			{...props}
		/>
	);
}

function OutputWorkshopActions({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="output-workshop-actions"
			className={cn("output-workshop-actions", className)}
			{...props}
		/>
	);
}

export {
	OutputWorkshopActions,
	OutputWorkshopCommandBar,
	OutputWorkshopIdentity,
	outputWorkshopKindLabel,
	OutputWorkshopStatus,
};
