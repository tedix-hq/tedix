import { germanCopy } from "@/shared/os-copy-de";
import {
	CaretRight,
	Copy,
	DotsThree,
	DownloadSimple,
	Folder,
	FolderOpen,
	PencilSimple,
	ShareNetwork,
	Trash,
	UsersThree,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import { OutputZipDialog } from "@/components/output-zip-dialog";
import { reportWorkspaceArchives } from "@/lib/workspace-item-archive";

/**
 * A folder in the Files tree: a row that opens and closes its contents, the
 * number of files inside it (subfolders included), and folder actions on
 * its "…" menu and on right-click.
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
	onEditableCopies,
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
	onEditableCopies?: () => void;
	children: ReactNode;
}) {
	const queryClient = useQueryClient();
	const [dialog, setDialog] = useState<
		"download" | "share" | "rename" | "delete" | null
	>(null);
	const name = path.split("/").pop() ?? path;
	const folderCount = useQuery({
		...osQuery.osWorkspaces.outputs.listFolders.queryOptions({
			input: { workspaceId, path },
		}),
		enabled: dialog === "delete",
	});
	const archiveCount = folderCount.data?.fileCount;
	const archive = useMutation({
		mutationFn: (expectedCount: number) =>
			osApi.osWorkspaces.outputs.archive({
				folder: { workspaceId, path, expectedCount },
			}),
		onSuccess: (result) => {
			if (!("applied" in result)) return;
			setDialog(null);
			const archived = result.applied.map(({ output }) => ({
				outputId: output.id,
				workspaceId: output.workspaceId,
				title: output.title,
			}));
			const refused = result.refused.length;
			const failure = refused
				? {
						count: refused,
						description: `${refused} ${refused === 1 ? "file stayed" : "files stayed"} in the folder. ${result.refused[0]!.message}`,
					}
				: undefined;
			if (archived.length)
				reportWorkspaceArchives(queryClient, archived, failure);
			else if (failure)
				toast.error(`Could not archive “${path}”`, {
					description: failure.description,
				});
			else toast.info(`No files to archive in “${path}”`);
			void refreshWorkspaceItems(queryClient);
		},
		onError: () => void folderCount.refetch(),
	});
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
				`Removed “${path}”; ${moved} ${moved === 1 ? "file" : "files"} moved to the main Files list`,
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
			{onEditableCopies && (
				<Item onClick={onEditableCopies}>
					<Copy size={14} /> Make editable copies…
				</Item>
			)}
			<Item onClick={() => setDialog("download")}>
				<DownloadSimple size={14} /> Download ZIP…
			</Item>
			<Item onClick={() => setDialog("share")}>
				<ShareNetwork size={14} /> Share folder…
			</Item>
			<Item onClick={() => setDialog("rename")}>
				<PencilSimple size={14} /> Rename folder…
			</Item>
			<Separator />
			<Item
				onClick={() => {
					archive.reset();
					setDialog("delete");
				}}
				disabled={remove.isPending || archive.isPending}
			>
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
										aria-label={germanCopy(
											`Actions for folder ${path}`,
											`Aktionen für den Ordner ${path}`,
										)}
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
			<OutputZipDialog
				open={dialog === "download"}
				onOpenChange={(open) => !open && setDialog(null)}
				selection={{ workspaceId, folderPath: path }}
			/>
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
				title={`Remove folder “${path}”?`}
				description={`Archiving includes subfolders. In Files → Archived you can review the folder and restore its files together or individually. If you keep the active files, they move to the main Files list.${shared ? " Keeping the files also removes access through the folder’s share links." : ""}`}
				confirmLabel={
					archiveCount === undefined
						? "Archive the folder and its files"
						: `Archive the folder and its ${archiveCount} ${archiveCount === 1 ? "file" : "files"}`
				}
				pendingLabel={remove.isPending ? "Removing…" : "Archiving…"}
				isPending={remove.isPending || archive.isPending}
				confirmDisabled={
					!archiveCount || folderCount.isFetching || folderCount.isError
				}
				error={archive.error ?? folderCount.error}
				onConfirm={() => {
					if (archiveCount) archive.mutate(archiveCount);
				}}
			>
				<Button
					variant="secondary"
					disabled={remove.isPending || archive.isPending}
					onClick={() =>
						remove.mutate(undefined, { onSuccess: () => setDialog(null) })
					}
				>
					Remove the folder, keep the files
				</Button>
			</ConfirmDialog>
		</>
	);
}
