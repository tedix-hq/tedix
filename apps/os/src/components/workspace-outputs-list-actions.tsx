import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	type DragEvent,
	type HTMLAttributes,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	type WorkspaceArchiveTarget,
	useArchiveWorkspaceItems,
} from "@/lib/workspace-item-archive";
import {
	MoveToFolderDialog,
	patchWorkspaceOutputs,
} from "./output-folder-dialog";
import { MoveOutputDialog } from "./output-move-dialog";
import type { WorkspaceOutputsPanelItem } from "./workspace-outputs-model";

export function useWorkspaceOutputsListActions({
	workspaceId,
	items,
	selectedItems,
	folders,
	newFolderRequest,
	removeFromSelection,
	onMoved,
}: {
	workspaceId?: string;
	items: readonly WorkspaceOutputsPanelItem[];
	selectedItems: WorkspaceOutputsPanelItem[];
	folders: string[];
	newFolderRequest: number;
	removeFromSelection: (keys: string[]) => void;
	onMoved?: (items: WorkspaceOutputsPanelItem[]) => void;
}) {
	const [filesToMove, setFilesToMove] = useState<
		WorkspaceOutputsPanelItem[] | null
	>(null);
	const [filesToFolder, setFilesToFolder] = useState<{
		items: WorkspaceOutputsPanelItem[];
		initialTarget?: string;
		chooseFiles?: boolean;
	} | null>(null);
	const archive = useArchiveWorkspaceItems((archived) =>
		removeFromSelection(
			archived.map((item) =>
				item.outputId ? `output:${item.outputId}` : `gadget:${item.gadgetId}`,
			),
		),
	);
	const canMoveSelection = selectedItems.every((item) => item.outputId);
	const bulkActions = {
		count: selectedItems.length,
		archive: () => {
			if (archive.isPending || !workspaceId) return;
			archive.mutate(
				selectedItems.map((item): WorkspaceArchiveTarget => ({
					workspaceId,
					title: item.title,
					...(item.outputId
						? {
								outputId: item.outputId,
								gadgetId:
									item.doc.type === "gadget" ? item.doc.id : item.mediaEditorId,
							}
						: { gadgetId: item.doc.id }),
				})),
			);
		},
		move: canMoveSelection ? () => setFilesToMove(selectedItems) : undefined,
		moveFolder: canMoveSelection
			? () => setFilesToFolder({ items: selectedItems })
			: undefined,
	};
	const moveToFolder = (item: WorkspaceOutputsPanelItem) =>
		setFilesToFolder({ items: [item] });

	// A folder needs at least one file. On phones, offer a picker when nothing
	// is selected so there is no need for modifier keys.
	const handledFolderRequest = useRef(newFolderRequest);
	useEffect(() => {
		if (newFolderRequest === handledFolderRequest.current) return;
		handledFolderRequest.current = newFolderRequest;
		const files = selectedItems.filter((item) => item.outputId);
		if (files.length) {
			setFilesToFolder({ items: files, initialTarget: "__new__" });
		} else if (window.matchMedia("(max-width: 819px)").matches) {
			const choices = items.filter((item) => item.outputId);
			if (choices.length) {
				setFilesToFolder({ items: choices, chooseFiles: true });
			} else {
				toast.message("Add a file before creating a folder");
			}
		} else {
			toast.message("Choose the files for the new folder", {
				description:
					"Select files with ⌘-click or Shift-click, then choose New › Folder… again. Or use Move to folder… on any file.",
			});
		}
	}, [items, newFolderRequest, selectedItems]);

	const queryClient = useQueryClient();
	const [dragging, setDragging] = useState<readonly string[] | null>(null);
	// "" is the workspace root; null means nothing is hovered.
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const moveByDrop = useMutation({
		mutationFn: async ({
			files,
			path,
		}: {
			files: WorkspaceOutputsPanelItem[];
			path: string | null;
		}) =>
			Promise.allSettled(
				files.map((file) =>
					osApi.osWorkspaces.outputs.setFolder({
						outputId: file.outputId!,
						folderPath: path,
					}),
				),
			),
		onMutate: ({ files, path }) => {
			const ids = new Set(files.map((file) => file.outputId));
			return patchWorkspaceOutputs(queryClient, workspaceId!, (row) =>
				ids.has(row.id) ? { ...row, folderPath: path } : row,
			);
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
		onSuccess: (results, { files, path }, undo) => {
			const refusal = results.find((result) => result.status === "rejected");
			const moved = files.filter(
				(_, index) => results[index]?.status === "fulfilled",
			);
			if (refusal) {
				undo?.();
				toast.error(
					moved.length
						? `Moved ${moved.length} of ${files.length} files`
						: "Could not move the dragged files",
					{ description: fileActionRefusal(refusal.reason, "move files") },
				);
			} else {
				toast.message(
					`Moved ${files.length === 1 ? `“${files[0]!.title}”` : `${files.length} files`} to ${path ? `“${path}”` : "the workspace root"}`,
				);
			}
			if (moved.length) {
				removeFromSelection(moved.map((file) => file.key));
				onMoved?.(moved);
			}
		},
		onError: (_error, _vars, undo) => undo?.(),
	});
	const clearDrag = () => {
		setDragging(null);
		setDropTarget(null);
	};
	const dragProps = (item: WorkspaceOutputsPanelItem, checked: boolean) => ({
		onDragStart: (event: DragEvent) => {
			const keys =
				checked && canMoveSelection
					? selectedItems.map((row) => row.key)
					: [item.key];
			event.dataTransfer.effectAllowed = "move";
			event.dataTransfer.setData("application/x-tedix-output", item.key);
			setDragging(keys);
		},
		onDragEnd: clearDrag,
	});
	// Dropping on a folder (or the root) moves the dragged files there.
	const dropOn = (path: string | null): HTMLAttributes<HTMLElement> => ({
		onDragOver: (event) => {
			if (!dragging) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "move";
			if (dropTarget !== (path ?? "")) setDropTarget(path ?? "");
		},
		onDragLeave: (event) => {
			if (event.currentTarget.contains(event.relatedTarget as Node | null))
				return;
			setDropTarget((target) => (target === (path ?? "") ? null : target));
		},
		onDrop: (event) => {
			if (!dragging) return;
			event.preventDefault();
			event.stopPropagation();
			const files = items.filter(
				(item) =>
					item.outputId &&
					dragging.includes(item.key) &&
					(item.folderPath ?? null) !== path,
			);
			clearDrag();
			if (files.length) moveByDrop.mutate({ files, path });
		},
	});
	const dialogs = (
		<>
			{workspaceId && filesToMove && (
				<MoveOutputDialog
					files={filesToMove.flatMap((item) =>
						item.outputId
							? [{ outputId: item.outputId, title: item.title }]
							: [],
					)}
					workspaceId={workspaceId}
					onClose={() => setFilesToMove(null)}
					onMoved={(files) => {
						const moved = filesToMove.filter((item) =>
							files.some((file) => file.outputId === item.outputId),
						);
						removeFromSelection(moved.map((item) => item.key));
						onMoved?.(moved);
					}}
				/>
			)}
			{workspaceId && filesToFolder && (
				<MoveToFolderDialog
					workspaceId={workspaceId}
					files={filesToFolder.items.flatMap((item) =>
						item.outputId
							? [{ outputId: item.outputId, title: item.title }]
							: [],
					)}
					folders={folders}
					currentFolder={
						!filesToFolder.chooseFiles && filesToFolder.items.length === 1
							? (filesToFolder.items[0]?.folderPath ?? null)
							: undefined
					}
					chooseFiles={filesToFolder.chooseFiles}
					initialTarget={filesToFolder.initialTarget}
					onClose={() => setFilesToFolder(null)}
					onMoved={(files) => {
						const moved = filesToFolder.items.filter((item) =>
							files.some((file) => file.outputId === item.outputId),
						);
						removeFromSelection(moved.map((item) => item.key));
					}}
				/>
			)}
		</>
	);
	return { bulkActions, dialogs, dragProps, dropOn, dropTarget, moveToFolder };
}
