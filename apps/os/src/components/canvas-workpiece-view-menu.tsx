import { CaretDown } from "@phosphor-icons/react";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import type { WorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { outputWorkshopKindLabel } from "@/components/output-workshop";
import type {
	CanvasWorkpieceMode,
	CanvasWorkpieceSelection,
} from "@/lib/canvas-search";

type CanvasWorkpieceModeOption = {
	value: CanvasWorkpieceMode;
	label: ReactNode;
	/** The label as plain words, for a name that cannot hold a badge. */
	text: string;
};

/**
 * The open item's views: the item, then for an app Code (counting the drafts
 * waiting there), Runs, Data (the records it saved, for the
 * people who build it) and Connections. The editor of a Doc, Sheet or Slides
 * file is named after its file and has no Runs view: editing a file is not a
 * run. For other items, Connections and Review join the row when opened from
 * the menu.
 */
export function canvasWorkpieceModeOptions(
	doc: CanvasWorkpieceSelection,
	outputKind?: OsOutputKind | WorkspaceFileMediaKind | null,
	/** Open drafts of a runtime app, counted on the Code tab. */
	draftCount = 0,
	activeMode: CanvasWorkpieceMode = "workpiece",
	/** The kind of file this app edits, when it is a file's editor. */
	fileEditorKind?: OsOutputKind | null,
	/** The app saves records and the viewer is its owner or a builder. */
	showData = false,
	/** The app runs server.js, so it declares operations people can list. */
	showOperations = false,
): CanvasWorkpieceModeOption[] {
	const itemLabel =
		doc.type === "gadget"
			? fileEditorKind === "document"
				? "Doc"
				: fileEditorKind
					? outputWorkshopKindLabel(fileEditorKind)
					: "App"
			: doc.type === "repository"
				? "Repository"
				: outputWorkshopKindLabel(outputKind);
	return [
		{ value: "workpiece", label: itemLabel, text: itemLabel },
		...(doc.type === "gadget"
			? [
					{
						value: "edit" as const,
						label:
							draftCount > 0 ? (
								<span className="inline-flex items-center gap-1.5">
									Code
									<Badge variant="info">{draftCount}</Badge>
								</span>
							) : (
								"Code"
							),
						text: "Code",
					},
					...(fileEditorKind
						? []
						: [
								{
									value: "history" as const,
									label: "Runs",
									text: "Runs",
								},
							]),
					...(showData
						? [{ value: "data" as const, label: "Data", text: "Data" }]
						: []),
					...(showOperations
						? [
								{
									value: "operations" as const,
									label: "Operations",
									text: "Operations",
								},
							]
						: []),
				]
			: []),
		...(doc.type === "gadget" || activeMode === "connections"
			? [
					{
						value: "connections" as const,
						label: "Connections",
						text: "Connections",
					},
				]
			: []),
		...(activeMode === "activity"
			? [{ value: "activity" as const, label: "Review", text: "Review" }]
			: []),
		...(activeMode === "change-records"
			? [
					{
						value: "change-records" as const,
						label: "Change records",
						text: "Change records",
					},
				]
			: []),
	];
}

/**
 * The phone form of the view tabs: one button in the open item's row, named
 * after the view on screen, that lists every view. It keeps the item's row to
 * a single line, so the open file gets the height the tab rail took.
 */
export function CanvasWorkpieceViewMenu({
	options,
	value,
	onValueChange,
	draftCount = 0,
}: {
	options: readonly CanvasWorkpieceModeOption[];
	value: CanvasWorkpieceMode;
	onValueChange: (mode: CanvasWorkpieceMode) => void;
	/** Open drafts, shown on the button while another view is on screen. */
	draftCount?: number;
}) {
	const current =
		options.find((option) => option.value === value) ?? options[0];
	if (!current) return null;
	const waiting = draftCount > 0 && current.value !== "edit";
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label={`View: ${current.text}${waiting ? `, ${draftCount} ${draftCount === 1 ? "draft" : "drafts"} in Code` : ""}`}
						className="canvas-workpiece-view-menu"
						size="sm"
						title="Choose a view"
						variant="outline"
					/>
				}
			>
				<span className="truncate">{current.text}</span>
				{waiting ? <Badge variant="info">{draftCount}</Badge> : null}
				<CaretDown aria-hidden className="shrink-0" size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuRadioGroup
					value={current.value}
					onValueChange={(next) => onValueChange(next as CanvasWorkpieceMode)}
				>
					{options.map((option) => (
						<DropdownMenuRadioItem
							closeOnClick
							key={option.value}
							value={option.value}
						>
							{option.label}
							<DropdownMenuRadioItemIndicator />
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
