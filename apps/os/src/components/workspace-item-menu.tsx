import {
	Archive,
	ArrowsLeftRight,
	CheckSquare,
	ArrowSquareOut,
	DotsThree,
	FolderSimplePlus,
	PencilSimple,
	PushPin,
	PushPinSlash,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	BlueprintAppUpdateDialog,
	useBlueprintAppUpdate,
} from "@/components/workspace-blueprint-update";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/kumo/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { toast } from "@/components/kumo/toast";
import { useOutputFileActions } from "@/components/output-file-actions";
import { patchWorkspaceOutputs } from "@/components/output-folder-dialog";
import {
	MAX_WORKSPACE_ITEM_NAME,
	type WorkspaceMenuItem,
	useWorkspaceItemActions,
} from "@/components/workspace-item-actions";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import {
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
} from "@/lib/query-options/workspaces";

export {
	MAX_WORKSPACE_ITEM_NAME,
	type WorkspaceMenuItem,
	WorkspaceItemRenameInput,
	useWorkspaceItemActions,
} from "@/components/workspace-item-actions";

/**
 * Wraps a Files row with its actions: a "…" button, the same menu on
 * right-click, renaming in place and archiving with Undo. A file
 * also gets its version history, a copy, and a move to another workspace.
 */
export function WorkspaceItemMenu({
	workspaceId,
	item,
	canRename = true,
	canUploadVersion,
	onOpen,
	onMoved,
	onDraftCreated,
	bulkActions,
	onMoveToFolder,
	onSelectMore,
	children,
}: {
	workspaceId: string;
	item: WorkspaceMenuItem;
	canRename?: boolean;
	canUploadVersion?: boolean;
	onOpen: () => void;
	onMoved?: () => void;
	onDraftCreated?: (gadgetId: string) => void;
	bulkActions?: {
		count: number;
		archive: () => void;
		move?: () => void;
		moveFolder?: () => void;
	};
	onMoveToFolder?: () => void;
	/** Starts choosing several files with this one. */
	onSelectMore?: () => void;
	children: ReactElement;
}) {
	const { rename, archive } = useWorkspaceItemActions(workspaceId, item);
	const gadgets = useQuery({
		...canvasGadgetsQueryOptions(workspaceId),
		enabled: Boolean(item.gadgetId),
	});
	const gadget = gadgets.data?.items.find((app) => app.id === item.gadgetId);
	const update = useBlueprintAppUpdate(workspaceId, gadget);
	const [updateOpen, setUpdateOpen] = useState(false);
	const file = useOutputFileActions(
		{
			outputId: item.outputId ?? "",
			title: item.title,
			workspaceId,
			canUploadVersion,
		},
		{ onMoved },
	);
	const queryClient = useQueryClient();
	const pin = useMutation({
		mutationFn: async (pinned: boolean) => {
			await osApi.osWorkspaces.outputs.pin({
				outputId: item.outputId!,
				pinned,
			});
		},
		onMutate: (pinned) => {
			const pinnedAt = pinned ? new Date().toISOString() : null;
			return patchWorkspaceOutputs(queryClient, workspaceId, (row) =>
				row.id === item.outputId ? { ...row, pinnedAt } : row,
			);
		},
		onSuccess: (_result, pinned) => {
			toast.message(
				pinned ? `Pinned “${item.title}”` : `Unpinned “${item.title}”`,
			);
		},
		onError: (error, pinned, undo) => {
			undo?.();
			toast.error(`Could not ${pinned ? "pin" : "unpin"} ${item.title}`, {
				description: fileActionRefusal(error, "update this file"),
			});
		},
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: canvasOutputsQueryOptions(workspaceId).queryKey,
			}),
	});
	const [renaming, setRenaming] = useState(false);
	const [draft, setDraft] = useState(item.title);
	const cancelled = useRef(false);
	const field = useRef<HTMLInputElement>(null);
	// A closing menu hands focus back to the row. Take focus only after that,
	// and ignore the blur it causes, or the rename would end as it starts.
	const armed = useRef(false);
	useEffect(() => {
		if (!renaming) return;
		armed.current = false;
		const timer = setTimeout(() => {
			armed.current = true;
			field.current?.focus();
			field.current?.select();
		}, 60);
		return () => clearTimeout(timer);
	}, [renaming]);
	const startRename = () => {
		setDraft(item.title);
		rename.reset();
		setRenaming(true);
	};
	const commit = () => {
		if (!armed.current) return;
		setRenaming(false);
		if (cancelled.current) {
			cancelled.current = false;
			return;
		}
		const next = draft.trim().slice(0, MAX_WORKSPACE_ITEM_NAME);
		if (next && next !== item.title) rename.mutate(next);
	};
	const actions = (
		Item: typeof DropdownMenuItem | typeof ContextMenuItem,
		Separator: () => ReactNode,
	) =>
		bulkActions ? (
			<>
				<Item onClick={bulkActions.move} disabled={!bulkActions.move}>
					<ArrowsLeftRight size={14} /> Move to workspace…
				</Item>
				{bulkActions.moveFolder ? (
					<Item onClick={bulkActions.moveFolder}>
						<FolderSimplePlus size={14} /> Move to folder…
					</Item>
				) : null}
				<Item onClick={bulkActions.archive}>
					<Archive size={14} /> Archive {bulkActions.count} selected
				</Item>
			</>
		) : (
			<>
				<Item onClick={onOpen}>
					<ArrowSquareOut size={14} /> Open
				</Item>
				{item.outputId ? (
					<Item
						onClick={() => pin.mutate(!item.pinned)}
						disabled={pin.isPending}
					>
						{item.pinned ? (
							<>
								<PushPinSlash size={14} /> Unpin
							</>
						) : (
							<>
								<PushPin size={14} /> Pin
							</>
						)}
					</Item>
				) : null}
				{onMoveToFolder ? (
					<Item onClick={onMoveToFolder}>
						<FolderSimplePlus size={14} /> Move to folder…
					</Item>
				) : null}
				{update && (
					<Item onClick={() => setUpdateOpen(true)}>
						Update from template <Badge variant="info">Update available</Badge>
					</Item>
				)}
				{onSelectMore ? (
					<Item onClick={onSelectMore}>
						<CheckSquare size={14} /> Select
					</Item>
				) : null}
				{canRename && (
					<Item onClick={startRename}>
						<PencilSimple size={14} /> Rename
					</Item>
				)}
				{item.outputId &&
					file.entries.map((entry) => (
						<Item
							key={entry.key}
							onClick={entry.onSelect}
							disabled={entry.disabled}
						>
							{entry.icon} {entry.label}
						</Item>
					))}
				<Separator />
				<Item onClick={archive.run} disabled={archive.isPending}>
					<Archive size={14} /> Archive
				</Item>
			</>
		);
	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger
					className="workspace-outputs-item"
					data-workspace-item-menu=""
				>
					{canRename && renaming ? (
						<Input
							aria-label={`Rename ${item.title}`}
							ref={field}
							className="workspace-outputs-rename"
							size="sm"
							value={draft}
							maxLength={MAX_WORKSPACE_ITEM_NAME}
							onChange={(event) => setDraft(event.target.value)}
							onBlur={commit}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									event.currentTarget.blur();
								} else if (event.key === "Escape") {
									cancelled.current = true;
									event.currentTarget.blur();
								}
							}}
						/>
					) : (
						<>
							{children}
							{update && <Badge variant="info">Update available</Badge>}
							<DropdownMenu>
								<DropdownMenuTrigger
									render={
										<Button
											aria-label={`Actions for ${item.title}`}
											className="workspace-outputs-more"
											size="icon-sm"
											variant="ghost"
										>
											<DotsThree size={16} weight="bold" />
										</Button>
									}
								/>
								<DropdownMenuContent align="end">
									{actions(DropdownMenuItem, () => (
										<DropdownMenuSeparator />
									))}
								</DropdownMenuContent>
							</DropdownMenu>
						</>
					)}
				</ContextMenuTrigger>
				<ContextMenuContent>
					{actions(ContextMenuItem, () => (
						<ContextMenuSeparator />
					))}
				</ContextMenuContent>
			</ContextMenu>
			{updateOpen && update && gadget && (
				<BlueprintAppUpdateDialog
					workspaceId={workspaceId}
					gadget={gadget}
					update={update}
					onClose={() => setUpdateOpen(false)}
					onDraftCreated={() => onDraftCreated?.(gadget.id)}
				/>
			)}
			{item.outputId && file.dialogs}
		</>
	);
}
