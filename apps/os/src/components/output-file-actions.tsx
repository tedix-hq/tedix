import {
	Archive,
	ArrowsLeftRight,
	ClockCounterClockwise,
	Copy,
	DotsThree,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsOutput } from "@tedix/api-contract/schemas/os-workspaces";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { MoveOutputDialog } from "@/components/output-move-dialog";
import { OutputVersionHistoryDialog } from "@/components/output-version-history";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQueryKeys } from "@/lib/os-query-options";
import { useArchiveWorkspaceItem } from "@/lib/workspace-item-archive";

export interface OutputFile {
	outputId: string;
	title: string;
	/** The workspace the file is in; null for a file outside any workspace. */
	workspaceId: string | null;
}

export interface OutputFileActionEntry {
	key: "history" | "duplicate" | "move" | "archive";
	label: string;
	icon: ReactNode;
	onSelect: () => void;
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
	const [open, setOpen] = useState<"history" | "move" | null>(null);
	const duplicate = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.outputs.duplicate({ outputId: file.outputId }),
		onSuccess: async ({ output }) => {
			toast.success(`Created “${output.title}”`);
			events.onDuplicated?.(output);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
			]);
		},
		onError: (error) =>
			toast.error(`“${file.title}” was not duplicated`, {
				description: fileActionRefusal(error, "duplicate this file"),
			}),
	});
	return {
		entries: [
			{
				key: "history",
				label: "Version history",
				icon: <ClockCounterClockwise size={14} />,
				onSelect: () => setOpen("history"),
			},
			{
				key: "duplicate",
				label: "Duplicate",
				icon: <Copy size={14} />,
				onSelect: () => !duplicate.isPending && duplicate.mutate(),
			},
			{
				key: "move",
				label: "Move to workspace…",
				icon: <ArrowsLeftRight size={14} />,
				onSelect: () => setOpen("move"),
			},
		],
		dialogs: (
			<>
				{open === "history" && (
					<OutputVersionHistoryDialog
						outputId={file.outputId}
						title={file.title}
						onClose={() => setOpen(null)}
					/>
				)}
				{open === "move" && (
					<MoveOutputDialog
						outputId={file.outputId}
						title={file.title}
						workspaceId={file.workspaceId}
						onClose={() => setOpen(null)}
						onMoved={(target) => {
							toast.success(`Moved “${file.title}” to ${target.name}`);
							events.onMoved?.(target);
						}}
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
	const [target, setTarget] = useState<OutputFile | null>(null);
	const archive = useArchiveWorkspaceItem(
		target ?? { outputId: "", title: "", workspaceId: null },
		() => {
			setTarget(null);
			onArchived?.();
		},
	);
	const entry: OutputFileActionEntry | null = file
		? {
				key: "archive",
				label: "Archive",
				icon: <Archive size={14} />,
				onSelect: () => {
					archive.reset();
					setTarget(file);
				},
			}
		: null;
	return {
		entry,
		dialog: target ? (
			<ConfirmDialog
				open
				onOpenChange={(open) => {
					if (!open) setTarget(null);
				}}
				title={`Archive “${target.title}”?`}
				description="The file leaves the workspace’s Files. You can restore it from the Files library."
				confirmLabel="Archive"
				pendingLabel="Archiving…"
				destructive
				isPending={archive.isPending}
				error={archive.error}
				onConfirm={() => archive.mutate()}
			/>
		) : null,
	};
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
						variant={entry.key === "archive" ? "danger" : undefined}
					>
						{entry.icon} {entry.label}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
