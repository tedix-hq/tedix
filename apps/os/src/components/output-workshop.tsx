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
} from "@phosphor-icons/react";
import type {
	WorkspaceFileMediaKind,
	WorkspaceUploadKind,
} from "@tedix/api-contract/schemas/workspace-files";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-workspaces";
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
	file: { label: "File", icon: File },
} satisfies Record<WorkspaceUploadKind, { label: string; icon: typeof Image }>;

function outputWorkshopKindLabel(
	kind: OsOutputKind | WorkspaceFileMediaKind | null | undefined,
) {
	if (kind === "document") return "Document";
	if (kind === "sheet") return "Sheet";
	if (kind === "presentation") return "Slides";
	return (kind && WORKSPACE_MEDIA_TYPES[kind]?.label) || "Workpiece";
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

function OutputWorkshopStage({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="output-workshop-stage"
			className={cn("output-workshop-stage", className)}
			{...props}
		/>
	);
}

function OutputWorkshopFooter({
	className,
	...props
}: ComponentProps<"footer">) {
	return (
		<footer
			data-slot="output-workshop-footer"
			className={cn("output-workshop-footer", className)}
			{...props}
		/>
	);
}

export {
	OutputWorkshopActions,
	OutputWorkshopCommandBar,
	OutputWorkshopFooter,
	OutputWorkshopIdentity,
	outputWorkshopKindLabel,
	OutputWorkshopStage,
	OutputWorkshopStatus,
};
