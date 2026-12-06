import {
	DotsThree,
	FolderOpen,
	PencilSimple,
	Trash,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactElement, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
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
 * A folder header in the Files list: the folder's name, its count, and a "…"
 * menu with rename and delete. Deleting a folder never deletes files — they
 * return to the workspace root.
 */
export function WorkspaceFolderRow({
	workspaceId,
	path,
	count,
}: {
	workspaceId: string;
	path: string;
	count: number;
}) {
	const queryClient = useQueryClient();
	const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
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
	return (
		<>
			<div className="workspace-outputs-folder" data-folder-path={path}>
				<FolderOpen aria-hidden className="workspace-outputs-icon" size={16} />
				<span className="workspace-outputs-folder-name" title={path}>
					{path.split("/").pop()}
				</span>
				<span className="workspace-outputs-folder-count">{count}</span>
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
						<DropdownMenuItem onClick={() => setDialog("rename")}>
							<PencilSimple size={14} /> Rename folder…
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							onClick={() => setDialog("delete")}
							disabled={remove.isPending}
						>
							<Trash size={14} /> Delete folder
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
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
				description={`Its ${count} ${count === 1 ? "file" : "files"} move back to the workspace root. No file is deleted.`}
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
