import { germanCopy } from "@/shared/os-copy-de";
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
	type SyntheticEvent,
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
	createDropdownMenuHandle,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { toast } from "@/components/kumo/toast";
import {
	type OutputFile,
	useOutputFileActions,
} from "@/components/output-file-actions";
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

export type WorkspaceItemMenuProps = {
	workspaceId: string;
	item: WorkspaceMenuItem;
	outputKind?: OutputFile["kind"];
	canRename?: boolean;
	canUploadVersion?: boolean;
	canStartPresentation?: boolean;
	onOpen: () => void;
	/** Swaps the row for a name field. */
	onRename: () => void;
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
};

export type WorkspaceMenuHandle = ReturnType<typeof createDropdownMenuHandle>;

/** Joins a list's one "…" menu to the button in each of its rows. */
export const useWorkspaceMenuHandle = () =>
	useState<WorkspaceMenuHandle>(createDropdownMenuHandle)[0];

const rowKey = (target: EventTarget | null | undefined) =>
	target instanceof Element
		? target.closest<HTMLElement>("[data-workspace-item-menu]")?.dataset
				.workspaceItemMenu
		: undefined;

/**
 * The actions of every row in a Files list: one "…" menu and one right-click
 * menu, filled for the row they open on. A menu per row made a workspace with
 * hundreds of files slow to open.
 */
export function WorkspaceItemMenus({
	handle,
	menuFor,
	children,
}: {
	handle: WorkspaceMenuHandle;
	/** What the row with this key offers; null once the row is gone. */
	menuFor: (key: string) => WorkspaceItemMenuProps | null;
	/** The list element, with a `WorkspaceItemRow` for each row. */
	children: ReactElement;
}) {
	const [key, setKey] = useState<string>();
	const menu = key === undefined ? null : menuFor(key);
	const choose = (event: SyntheticEvent) => {
		const next = rowKey(event.target);
		if (next !== undefined) setKey(next);
		// Between rows the browser's own menu opens; a folder has its own.
		else if (!(event.target as Element).closest(".workspace-outputs-folder"))
			event.stopPropagation();
	};
	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger
					onContextMenuCapture={choose}
					onTouchStartCapture={choose}
					render={children}
				/>
				{menu ? <ItemMenu key={key} {...menu} kind="context" /> : null}
			</ContextMenu>
			<DropdownMenu
				handle={handle}
				onOpenChange={(open, details) => {
					const next = open ? rowKey(details.trigger) : undefined;
					if (next !== undefined) setKey(next);
				}}
			>
				{menu ? <ItemMenu key={key} {...menu} kind="dropdown" /> : null}
			</DropdownMenu>
		</>
	);
}

/** A Files row with its "…" button, or the field that renames it. */
export function WorkspaceItemRow({
	itemKey,
	workspaceId,
	item,
	handle,
	renaming,
	onRenamed,
	children,
}: {
	itemKey: string;
	workspaceId: string;
	item: WorkspaceMenuItem;
	handle: WorkspaceMenuHandle;
	renaming: boolean;
	onRenamed: () => void;
	children: ReactNode;
}) {
	return (
		<div className="workspace-outputs-item" data-workspace-item-menu={itemKey}>
			{renaming ? (
				<ItemRename workspaceId={workspaceId} item={item} onDone={onRenamed} />
			) : (
				<>
					{children}
					{item.gadgetId ? (
						<AppUpdateBadge
							workspaceId={workspaceId}
							gadgetId={item.gadgetId}
						/>
					) : null}
					<DropdownMenuTrigger
						handle={handle}
						render={
							<Button
								aria-label={germanCopy(
									`Actions for ${item.title}`,
									`Aktionen für ${item.title}`,
								)}
								className="workspace-outputs-more"
								size="icon-sm"
								variant="ghost"
							>
								<DotsThree size={16} weight="bold" />
							</Button>
						}
					/>
				</>
			)}
		</div>
	);
}

/** An app's newer template version. A file has none. */
function useItemUpdate(workspaceId: string, gadgetId: string | undefined) {
	const gadgets = useQuery({
		...canvasGadgetsQueryOptions(workspaceId),
		enabled: Boolean(gadgetId),
	});
	const gadget = gadgets.data?.items.find((app) => app.id === gadgetId);
	return { gadget, update: useBlueprintAppUpdate(workspaceId, gadget) };
}

function AppUpdateBadge({
	workspaceId,
	gadgetId,
}: {
	workspaceId: string;
	gadgetId: string;
}) {
	return useItemUpdate(workspaceId, gadgetId).update ? (
		<Badge variant="info">Update available</Badge>
	) : null;
}

function ItemRename({
	workspaceId,
	item,
	onDone,
}: {
	workspaceId: string;
	item: WorkspaceMenuItem;
	onDone: () => void;
}) {
	const { rename } = useWorkspaceItemActions(workspaceId, item);
	const [draft, setDraft] = useState(item.title);
	const cancelled = useRef(false);
	const field = useRef<HTMLInputElement>(null);
	// A closing menu hands focus back to the row. Take focus only after that,
	// and ignore the blur it causes, or the rename would end as it starts.
	const armed = useRef(false);
	useEffect(() => {
		const timer = setTimeout(() => {
			armed.current = true;
			field.current?.focus();
			field.current?.select();
		}, 60);
		return () => clearTimeout(timer);
	}, []);
	const commit = () => {
		if (!armed.current) return;
		const next = draft.trim().slice(0, MAX_WORKSPACE_ITEM_NAME);
		if (!cancelled.current && next && next !== item.title) rename.mutate(next);
		onDone();
	};
	return (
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
	);
}

/** One menu's entries for one row, with the dialogs they open. */
function ItemMenu({
	kind,
	workspaceId,
	item,
	outputKind,
	canRename = true,
	canUploadVersion,
	canStartPresentation,
	onOpen,
	onRename,
	onMoved,
	onDraftCreated,
	bulkActions,
	onMoveToFolder,
	onSelectMore,
}: WorkspaceItemMenuProps & { kind: "context" | "dropdown" }) {
	const { archive } = useWorkspaceItemActions(workspaceId, item);
	const { gadget, update } = useItemUpdate(workspaceId, item.gadgetId);
	const [updateOpen, setUpdateOpen] = useState(false);
	const file = useOutputFileActions(
		{
			outputId: item.outputId ?? "",
			title: item.title,
			workspaceId,
			kind: outputKind,
			canUploadVersion,
			canStartPresentation,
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
				{canRename && (
					<Item onClick={onRename}>
						<PencilSimple size={14} /> Rename
					</Item>
				)}
				{onSelectMore ? (
					<Item onClick={onSelectMore}>
						<CheckSquare size={14} /> Select
					</Item>
				) : null}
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
			{kind === "dropdown" ? (
				<DropdownMenuContent align="end">
					{actions(DropdownMenuItem, () => (
						<DropdownMenuSeparator />
					))}
				</DropdownMenuContent>
			) : (
				<ContextMenuContent>
					{actions(ContextMenuItem, () => (
						<ContextMenuSeparator />
					))}
				</ContextMenuContent>
			)}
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
