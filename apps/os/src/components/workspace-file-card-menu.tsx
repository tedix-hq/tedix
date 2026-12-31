import {
	Archive,
	ArrowSquareOut,
	DotsThree,
	PencilSimple,
} from "@phosphor-icons/react";
import { WithTooltip } from "@/components/kumo/tooltip";
import { useId, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { useOutputFileActions } from "@/components/output-file-actions";
import {
	MAX_WORKSPACE_ITEM_NAME,
	useWorkspaceItemActions,
} from "@/components/workspace-item-menu";

/**
 * The "…" button on a workspace file card. It offers what the Files list row
 * menu offers: open, rename, version history, a copy, a move to another
 * workspace, and archive. A card has no room to rename in place, so the new
 * name is typed in a dialog. The server decides whether each action is
 * allowed; a refusal is shown and nothing changes.
 */
export function WorkspaceFileCardMenu({
	workspaceId,
	outputId,
	title,
	kindLabel,
	canUploadVersion,
	canStartPresentation,
	onOpen,
	onGone,
}: {
	workspaceId: string;
	outputId: string;
	title: string;
	kindLabel: string;
	canUploadVersion?: boolean;
	canStartPresentation?: boolean;
	onOpen: () => void;
	/** The file moved away; close whatever was showing it. */
	onGone?: () => void;
}) {
	const { rename, archive } = useWorkspaceItemActions(workspaceId, {
		title,
		kindLabel,
		outputId,
	});
	const file = useOutputFileActions(
		{ outputId, title, workspaceId, canUploadVersion, canStartPresentation },
		{ onMoved: onGone },
	);
	const [draft, setDraft] = useState<string | null>(null);
	const formId = useId();
	const name = (draft ?? "").trim().slice(0, MAX_WORKSPACE_ITEM_NAME);
	const saveName = () => {
		if (!name || name === title) return setDraft(null);
		rename.mutate(name, { onSuccess: () => setDraft(null) });
	};
	return (
		<>
			<DropdownMenu>
				<WithTooltip label="File actions">
					<DropdownMenuTrigger
						render={
							<Button
								aria-label={`Actions for ${title}`}
								size="icon-sm"
								variant="ghost"
								className="relative z-10"
							/>
						}
					>
						<DotsThree size={16} weight="bold" />
					</DropdownMenuTrigger>
				</WithTooltip>
				<DropdownMenuContent align="end">
					<DropdownMenuItem onClick={onOpen}>
						<ArrowSquareOut size={14} /> Open
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => {
							rename.reset();
							setDraft(title);
						}}
					>
						<PencilSimple size={14} /> Rename
					</DropdownMenuItem>
					{file.entries.map((entry) => (
						<DropdownMenuItem
							key={entry.key}
							onClick={entry.onSelect}
							disabled={entry.disabled}
						>
							{entry.icon} {entry.label}
						</DropdownMenuItem>
					))}
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={archive.run} disabled={archive.isPending}>
						<Archive size={14} /> Archive
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{file.dialogs}
			<ConfirmDialog
				open={draft !== null}
				onOpenChange={(open) => !open && setDraft(null)}
				title={`Rename “${title}”`}
				description="The new name shows everywhere this file is listed."
				confirmLabel="Rename"
				pendingLabel="Renaming…"
				isPending={rename.isPending}
				confirmDisabled={!name}
				form={formId}
				onConfirm={saveName}
			>
				<form
					id={formId}
					onSubmit={(event) => {
						event.preventDefault();
						saveName();
					}}
				>
					<Input
						aria-label="File name"
						autoFocus
						maxLength={MAX_WORKSPACE_ITEM_NAME}
						value={draft ?? ""}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</form>
			</ConfirmDialog>
		</>
	);
}
