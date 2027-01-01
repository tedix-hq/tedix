import { germanCopy } from "@/shared/os-copy-de";
import {
	Archive,
	ArrowsLeftRight,
	Bell,
	ClockCounterClockwise,
	Copy,
	DotsThree,
	GitDiff,
	Presentation,
	UploadSimple,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { MoveOutputDialog } from "@/components/output-move-dialog";
import { OutputVersionHistoryDialog } from "@/components/output-version-history";
import { ResourceNewsDialog } from "@/components/resource-news-dialog";
import { refreshWorkspaceFileLists } from "@/components/workspace-file-upload";
import { useDuplicateOutput } from "@/lib/use-duplicate-output";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { localChatOffHint } from "@/lib/local-inference";
import { offerWorkspaceChatDraft } from "@/lib/workspace-chat-draft-handoff";
import { useArchiveWorkspaceItem } from "@/lib/workspace-item-archive";
import { uploadWorkspaceFile } from "@/lib/workspace-file-upload";

export interface OutputFile {
	outputId: string;
	title: string;
	/** The workspace the file is in; null for a file outside any workspace. */
	workspaceId: string | null;
	kind?: OsOutput["kind"];
	canUploadVersion?: boolean;
	canStartPresentation?: boolean;
}

export interface OutputFileActionEntry {
	key:
		| "presentation"
		| "history"
		| "compare"
		| "upload-version"
		| "duplicate"
		| "move"
		| "archive"
		| "news";
	label: string;
	icon: ReactNode;
	onSelect: () => void;
	disabled?: boolean;
}

export function presentationFromDocumentAction({
	outputId,
	title,
	workspaceId,
}: OutputFile): OutputFileActionEntry | null {
	if (!workspaceId || !outputId) return null;
	return {
		key: "presentation",
		label: germanCopy(
			"Create presentation from document",
			"Präsentation aus Dokument erstellen",
		),
		icon: <Presentation size={14} />,
		onSelect: () => {
			const aiOff = localChatOffHint();
			if (aiOff) {
				toast.message(
					germanCopy(
						"Creating a presentation from a document needs AI",
						"Für eine Präsentation aus einem Dokument ist KI erforderlich",
					),
					{
						description: aiOff,
					},
				);
				return;
			}
			const prompt = `Read the document ${JSON.stringify(title)} (file ID: ${outputId}) and use it to create a short presentation. Prepare it for my review without changing the source document.`;
			if (!offerWorkspaceChatDraft(workspaceId, prompt))
				toast.message(
					germanCopy(
						"Open this document in its workspace to start a presentation.",
						"Öffne das Dokument in seinem Arbeitsbereich, um eine Präsentation zu erstellen.",
					),
				);
		},
	};
}

/**
 * Housekeeping for one file: its version history, a copy next to it, and a
 * move to another workspace. Returns the menu entries and the dialogs they
 * open, so a row menu and a page menu offer exactly the same things.
 */
export function useOutputFileActions(
	file: OutputFile,
	events: {
		onDuplicated?: (copy: OsOutput) => void;
		onMoved?: (target: { id: string; name: string }) => void;
	} = {},
): { entries: OutputFileActionEntry[]; dialogs: ReactNode } {
	const queryClient = useQueryClient();
	const versionPicker = useRef<HTMLInputElement>(null);
	const uploadVersion = useMutation({
		mutationFn: (body: File) =>
			uploadWorkspaceFile(file.workspaceId!, body, undefined, {
				versionOfOutputId: file.outputId,
				onWaiting: (waiting) => {
					if (waiting)
						toast.info(`Waiting for connection to upload “${file.title}”`);
				},
			}),
		onSuccess: () => {
			toast.success(`Uploaded a new version of “${file.title}”`);
			void refreshWorkspaceFileLists(queryClient, file.workspaceId!).catch(
				() => {},
			);
		},
		onError: (error) =>
			toast.error(`Could not upload a new version of “${file.title}”`, {
				description: fileActionRefusal(error, "upload a new version"),
			}),
	});
	const [open, setOpen] = useState<
		"history" | "compare" | "move" | "news" | null
	>(null);
	const duplicate = useDuplicateOutput(events.onDuplicated);
	const presentation = file.canStartPresentation
		? presentationFromDocumentAction(file)
		: null;
	return {
		// Most used first.
		entries: [
			{
				key: "history",
				label: germanCopy("Version history", "Versionsverlauf"),
				icon: <ClockCounterClockwise size={14} />,
				onSelect: () => setOpen("history"),
			},
			{
				key: "duplicate",
				label: germanCopy("Duplicate", "Duplizieren"),
				icon: <Copy size={14} />,
				onSelect: () =>
					!duplicate.isPending &&
					duplicate.mutate({ id: file.outputId, title: file.title }),
			},
			{
				key: "move",
				label: germanCopy(
					"Move to workspace…",
					"In Arbeitsbereich verschieben …",
				),
				icon: <ArrowsLeftRight size={14} />,
				onSelect: () => setOpen("move"),
			},
			...(file.canUploadVersion && file.workspaceId
				? [
						{
							key: "upload-version" as const,
							label: uploadVersion.isPending
								? germanCopy(
										"Uploading new version…",
										"Neue Version wird hochgeladen …",
									)
								: germanCopy("Upload new version", "Neue Version hochladen"),
							icon: <UploadSimple size={14} />,
							disabled: uploadVersion.isPending,
							onSelect: () => versionPicker.current?.click(),
						},
					]
				: []),
			...(file.kind === "document"
				? [
						{
							key: "compare" as const,
							label: germanCopy("Compare documents", "Dokumente vergleichen"),
							icon: <GitDiff size={14} />,
							onSelect: () => setOpen("compare"),
						},
					]
				: []),
			...(presentation ? [presentation] : []),
			...(file.workspaceId && file.outputId
				? [
						{
							key: "news" as const,
							label: germanCopy("File updates…", "Dateiaktualisierungen …"),
							icon: <Bell size={14} />,
							onSelect: () => setOpen("news"),
						},
					]
				: []),
		],
		dialogs: (
			<>
				{file.canUploadVersion && file.workspaceId && (
					<input
						ref={versionPicker}
						type="file"
						className="hidden"
						aria-label={`Upload new version of ${file.title}`}
						onChange={(event) => {
							const body = event.currentTarget.files?.[0];
							event.currentTarget.value = "";
							if (body && !uploadVersion.isPending) uploadVersion.mutate(body);
						}}
					/>
				)}
				{file.workspaceId && file.outputId ? (
					<ResourceNewsDialog
						target={{
							type: "file",
							id: file.outputId,
							workspaceId: file.workspaceId,
						}}
						open={open === "news"}
						onOpenChange={(visible) => setOpen(visible ? "news" : null)}
					/>
				) : null}
				{(open === "history" || open === "compare") && (
					<OutputVersionHistoryDialog
						outputId={file.outputId}
						title={file.title}
						isSheet={file.kind === "sheet"}
						canCompare={file.kind === "document"}
						startComparing={open === "compare"}
						onClose={() => setOpen(null)}
					/>
				)}
				{open === "move" && (
					<MoveOutputDialog
						files={[file]}
						workspaceId={file.workspaceId}
						onClose={() => setOpen(null)}
						onMoved={(_files, target) => events.onMoved?.(target)}
					/>
				)}
			</>
		),
	};
}

export function useOutputArchiveAction(
	file: OutputFile | null,
	onArchived?: () => void,
) {
	const archive = useArchiveWorkspaceItem(file, onArchived);
	if (!file) return null;
	return {
		key: "archive",
		label: germanCopy("Archive", "Archivieren"),
		icon: <Archive size={14} />,
		onSelect: archive.run,
		disabled: archive.isPending,
	} satisfies OutputFileActionEntry;
}

/** The same file actions as a "…" button, for a page that shows one file. */
export function OutputFileMenuButton({
	title,
	entries,
	className,
}: {
	title: string;
	entries: OutputFileActionEntry[];
	className?: string;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label={`More actions for ${title}`}
						className={className}
						size="icon-sm"
						variant="outline"
					>
						<DotsThree size={16} weight="bold" />
					</Button>
				}
			/>
			<DropdownMenuContent align="end">
				{entries.map((entry) => (
					<DropdownMenuItem
						key={entry.key}
						onClick={entry.onSelect}
						disabled={entry.disabled}
					>
						{entry.icon} {entry.label}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
