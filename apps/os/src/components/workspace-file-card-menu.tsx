import { germanCopy } from "@/shared/os-copy-de";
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
import {
	type OutputFile,
	useOutputFileActions,
} from "@/components/output-file-actions";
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
	kind,
	canUploadVersion,
	canStartPresentation,
	onOpen,
	onGone,
}: {
	workspaceId: string;
	outputId: string;
	title: string;
	kindLabel: string;
	kind: OutputFile["kind"];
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
		{
			outputId,
			title,
			workspaceId,
			kind,
			canUploadVersion,
			canStartPresentation,
		},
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
				<WithTooltip label={germanCopy("File actions", "Dateiaktionen")}>
					<DropdownMenuTrigger
						render={
							<Button
								aria-label={germanCopy(
									`Actions for ${title}`,
									`Aktionen für ${title}`,
								)}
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
						<ArrowSquareOut size={14} /> {germanCopy("Open", "Offen")}
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => {
							rename.reset();
							setDraft(title);
						}}
					>
						<PencilSimple size={14} /> {germanCopy("Rename", "Umbenennen")}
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
						<Archive size={14} /> {germanCopy("Archive", "Archivieren")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{file.dialogs}
			<ConfirmDialog
				open={draft !== null}
				onOpenChange={(open) => !open && setDraft(null)}
				title={`Rename “${title}”`}
				description={germanCopy(
					"The new name shows everywhere this file is listed.",
					"Der neue Name erscheint überall, wo diese Datei angezeigt wird.",
				)}
				confirmLabel={germanCopy("Rename", "Umbenennen")}
				pendingLabel={germanCopy("Renaming…", "Wird umbenannt …")}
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
						aria-label={germanCopy("File name", "Dateiname")}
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
