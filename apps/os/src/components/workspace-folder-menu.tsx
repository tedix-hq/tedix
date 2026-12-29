import {
	CaretRight,
	DotsThree,
	Folder,
	FolderOpen,
	PencilSimple,
	ShareNetwork,
	Trash,
	UsersThree,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	type CSSProperties,
	type HTMLAttributes,
	type ReactNode,
	useState,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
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
import { toast } from "@/components/kumo/toast";
import { ShareDialog } from "@/components/share-controls";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	patchWorkspaceOutputs,
	RenameFolderDialog,
	renamedFolderPath,
} from "@/components/output-folder-dialog";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQueryKeys } from "@/lib/os-query-options";

/**
 * A folder in the Files tree: a row that opens and closes its contents, the
 * number of files inside it (subfolders included), and share, rename and delete on
 * its "…" menu and on right-click. Deleting a folder never deletes files —
 * they return to the workspace root.
 */
export function WorkspaceFolderRow({
	workspaceId,
	path,
	count,
	depth,
	shared,
	open,
	onOpenChange,
	dropProps,
	dropActive,
	children,
}: {
	workspaceId: string;
	path: string;
	/** Files in this folder and every subfolder. */
	count: number;
	/** Nesting level; 0 for a folder at the workspace root. */
	depth: number;
	/** People can open it through a link right now. */
	shared?: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Drag handlers that make this row a drop target for files. */
	dropProps?: HTMLAttributes<HTMLElement>;
	/** True while a dragged file is over this row. */
	dropActive?: boolean;
	children: ReactNode;
}) {
	const queryClient = useQueryClient();
	const [dialog, setDialog] = useState<"share" | "rename" | "delete" | null>(
		null,
	);
	const name = path.split("/").pop() ?? path;
	const remove = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.outputs.deleteFolder({ workspaceId, path }),
		onMutate: () =>
			patchWorkspaceOutputs(queryClient, workspaceId, (row) => ({
				...row,
				folderPath: renamedFolderPath(row.folderPath, path, null),
			})),
		onSuccess: ({ moved }) => {
			toast.message(
				`Deleted “${path}”; ${moved} ${moved === 1 ? "file" : "files"} moved to the workspace root`,
			);
		},
		onError: (error, _variables, undo) => {
			undo?.();
			toast.error(`Could not delete “${path}”`, {
				description: fileActionRefusal(error, "delete this folder"),
			});
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
	});
	const actions = (
		Item: typeof DropdownMenuItem | typeof ContextMenuItem,
		Separator: () => ReactNode,
	) => (
		<>
			<Item onClick={() => setDialog("share")}>
				<ShareNetwork size={14} /> Share folder…
			</Item>
			<Item onClick={() => setDialog("rename")}>
				<PencilSimple size={14} /> Rename folder…
			</Item>
			<Separator />
			<Item onClick={() => setDialog("delete")} disabled={remove.isPending}>
				<Trash size={14} /> Delete folder
			</Item>
		</>
	);
	return (
		<>
			<Collapsible open={open} onOpenChange={onOpenChange}>
				<ContextMenu>
					<ContextMenuTrigger
						className="workspace-outputs-folder"
						data-folder-path={path}
						data-drop-active={dropActive || undefined}
						{...(dropProps as object)}
						style={{ "--workspace-outputs-depth": depth } as CSSProperties}
					>
						<CollapsibleTrigger
							className="workspace-outputs-folder-toggle"
							flush
							title={path}
						>
							<CaretRight
								aria-hidden
								className="workspace-outputs-folder-caret"
								size={12}
								weight="bold"
							/>
							{open ? (
								<FolderOpen
									aria-hidden
									className="workspace-outputs-icon"
									size={16}
								/>
							) : (
								<Folder
									aria-hidden
									className="workspace-outputs-icon"
									size={16}
								/>
							)}
							<span className="workspace-outputs-folder-name">{name}</span>
							{shared ? (
								<UsersThree
									aria-label="Shared with people by name"
									className="ml-1 shrink-0"
									size={14}
								/>
							) : null}
							<span className="workspace-outputs-folder-count">{count}</span>
						</CollapsibleTrigger>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										aria-label={`Actions for folder ${path}`}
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
					</ContextMenuTrigger>
					<ContextMenuContent>
						{actions(ContextMenuItem, () => (
							<ContextMenuSeparator />
						))}
					</ContextMenuContent>
				</ContextMenu>
				<CollapsibleContent>{children}</CollapsibleContent>
			</Collapsible>
			<ShareDialog
				open={dialog === "share"}
				onOpenChange={(open) => !open && setDialog(null)}
				folder={{ workspaceId, path }}
				resourceName={name}
			/>
			{dialog === "rename" && (
				<RenameFolderDialog
					workspaceId={workspaceId}
					from={path}
					onClose={() => setDialog(null)}
				/>
			)}
			<ConfirmDialog
				open={dialog === "delete"}
				onOpenChange={(open) => !open && setDialog(null)}
				title={`Delete folder “${path}”?`}
				description={`Its ${count} ${count === 1 ? "file" : "files"} move back to the workspace root. No file is deleted.${shared ? " People you shared the folder with can no longer open it." : ""}`}
				confirmLabel="Delete folder"
				pendingLabel="Deleting…"
				isPending={remove.isPending}
				onConfirm={() =>
					remove.mutate(undefined, {
						onSuccess: () => setDialog(null),
					})
				}
			/>
		</>
	);
}
