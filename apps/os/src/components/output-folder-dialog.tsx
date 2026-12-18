import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Folder, FolderPlus } from "@phosphor-icons/react";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import { useId, useMemo, useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Radio } from "@/components/kumo/radio";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import {
	canvasOutputsQueryOptions,
	workspaceOutputFoldersQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";

/**
 * Apply a pin or folder change to the workspace's Files list before the
 * server confirms it, so the row moves the moment the person acts instead of
 * after the refetch. Returns an undo that restores the list as it was.
 */
export async function patchWorkspaceOutputs(
	queryClient: QueryClient,
	workspaceId: string,
	change: (row: OsOutput) => OsOutput,
): Promise<() => void> {
	const { queryKey } = canvasOutputsQueryOptions(workspaceId);
	await queryClient.cancelQueries({ queryKey });
	const previous = queryClient.getQueryData(queryKey);
	queryClient.setQueryData(queryKey, (current) =>
		current ? { ...current, items: current.items.map(change) } : current,
	);
	return () => queryClient.setQueryData(queryKey, previous);
}

/** The path a file in `path` ends up in when folder `from` becomes `to`. */
export function renamedFolderPath(
	path: string | null | undefined,
	from: string,
	to: string | null,
): string | null | undefined {
	if (path === from) return to;
	if (path?.startsWith(`${from}/`))
		return to === null ? null : `${to}${path.slice(from.length)}`;
	return path;
}

/**
 * The folder path a typed name becomes: trimmed, empty segments dropped.
 * Returns null when nothing usable remains.
 */
export function normalizeFolderInput(value: string): string | null {
	const path = value
		.split("/")
		.map((segment) => segment.trim())
		.filter(Boolean)
		.join("/")
		.slice(0, OS_OUTPUT_FOLDER_PATH_MAX_LENGTH)
		.replace(/\/$/, "");
	return path || null;
}

/**
 * Pick the workspace folder a file (or the selected files) moves to. The
 * choices are the root and every folder already in use; a "New folder" field
 * creates one by moving into it — folders only exist while a file names them.
 */
export function MoveToFolderDialog({
	workspaceId,
	files,
	folders: knownFolders,
	initialTarget = "",
	onClose,
	onMoved,
}: {
	workspaceId: string;
	files: readonly { outputId: string; title: string }[];
	/** Preselected choice; "__new__" opens straight on the new-folder field. */
	initialTarget?: string;
	/** Folder paths currently in use in this workspace. */
	folders: readonly string[];
	onClose: () => void;
	onMoved?: (
		files: readonly { outputId: string; title: string }[],
		folderPath: string | null,
	) => void;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	// The server's list covers folders the loaded files do not show.
	const serverFolders = useQuery(
		workspaceOutputFoldersQueryOptions(workspaceId),
	);
	const folders = useMemo(
		() =>
			[
				...new Set([...knownFolders, ...(serverFolders.data?.items ?? [])]),
			].sort((a, b) => a.localeCompare(b)),
		[knownFolders, serverFolders.data],
	);
	const [target, setTarget] = useState<string>(initialTarget);
	const [newFolder, setNewFolder] = useState("");
	const creatingNew = target === "__new__";
	const folderPath = creatingNew
		? normalizeFolderInput(newFolder)
		: target === "__root__"
			? null
			: target || null;
	const single = files.length === 1 ? files[0] : undefined;
	const subject = single ? `“${single.title}”` : `${files.length} files`;
	const action = single ? "move this file" : "move the selected files";
	const move = useMutation({
		mutationFn: async (path: string | null) => {
			const results = await Promise.allSettled(
				files.map(({ outputId }) =>
					osApi.osWorkspaces.outputs.setFolder({
						outputId,
						folderPath: path,
					}),
				),
			);
			const moved = files.filter(
				(_, index) => results[index]?.status === "fulfilled",
			);
			const refusal = results.find((result) => result.status === "rejected");
			if (refusal && !moved.length) throw refusal.reason;
			return { moved, refusal };
		},
		onMutate: (path) => {
			const ids = new Set(files.map((file) => file.outputId));
			return patchWorkspaceOutputs(queryClient, workspaceId, (row) =>
				ids.has(row.id) ? { ...row, folderPath: path } : row,
			);
		},
		onError: (_error, _path, undo) => undo?.(),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
		onSuccess: ({ moved, refusal }, path, undo) => {
			const where = path ? `“${path}”` : "the workspace root";
			if (refusal) {
				// A partial refusal leaves the list to the refetch rather than
				// guessing which rows the server kept.
				undo();
				toast.error(
					`Moved ${moved.length} of ${files.length} files to ${where}`,
					{ description: fileActionRefusal(refusal.reason, action) },
				);
			} else {
				toast.message(`Moved ${subject} to ${where}`);
			}
			if (!moved.length) return;
			onClose();
			onMoved?.(moved, path);
		},
	});
	const save = () => {
		if (creatingNew && !folderPath) return;
		move.mutate(folderPath);
	};
	return (
		<Dialog open onOpenChange={(open) => !open && !move.isPending && onClose()}>
			<DialogContent size="sm" showCloseButton={!move.isPending}>
				<DialogHeader>
					<DialogTitle>Move to folder</DialogTitle>
					<DialogDescription>
						Choose a folder for {subject}, or type a new folder name.
					</DialogDescription>
				</DialogHeader>
				<Radio.Group
					legend="Folders"
					appearance="card"
					className="min-w-0 [&_[data-kumo-part=items]]:max-h-64 [&_[data-kumo-part=items]]:overflow-y-auto"
					value={target}
					onValueChange={setTarget}
					disabled={move.isPending}
				>
					<Radio.Item value="__root__" label="No folder (workspace root)" />
					{folders.map((path) => (
						<Radio.Item
							key={path}
							value={path}
							label={
								<span className="flex min-w-0 items-center gap-1.5">
									<Folder size={14} className="shrink-0" aria-hidden />
									<span className="truncate">{path}</span>
								</span>
							}
						/>
					))}
					<Radio.Item
						value="__new__"
						label={
							<span className="flex min-w-0 items-center gap-1.5">
								<FolderPlus size={14} className="shrink-0" aria-hidden />
								New folder…
							</span>
						}
					/>
				</Radio.Group>
				{creatingNew ? (
					<form
						id={formId}
						onSubmit={(event) => {
							event.preventDefault();
							save();
						}}
					>
						<Input
							aria-label="New folder name"
							autoFocus
							placeholder="Folder name (use / for subfolders)"
							value={newFolder}
							onChange={(event) => setNewFolder(event.target.value)}
						/>
					</form>
				) : null}
				{move.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							{fileActionRefusal(move.error, action)}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button variant="outline" disabled={move.isPending} onClick={onClose}>
						Cancel
					</Button>
					<Button
						loading={move.isPending}
						disabled={!target || (creatingNew && !folderPath)}
						onClick={save}
					>
						{move.isPending ? "Moving…" : "Move"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** Rename a folder: every file under the path moves to the new path. */
export function RenameFolderDialog({
	workspaceId,
	from,
	onClose,
}: {
	workspaceId: string;
	from: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const [name, setName] = useState(from.split("/").pop() ?? from);
	const parent = from.includes("/")
		? from.slice(0, from.lastIndexOf("/"))
		: null;
	const to = normalizeFolderInput(parent ? `${parent}/${name}` : name);
	const rename = useMutation({
		mutationFn: async (path: string) => {
			if (!to) throw new Error("The folder needs a name");
			return osApi.osWorkspaces.outputs.renameFolder({
				workspaceId,
				from,
				to: path,
			});
		},
		onMutate: (path) =>
			patchWorkspaceOutputs(queryClient, workspaceId, (row) => ({
				...row,
				folderPath: renamedFolderPath(row.folderPath, from, path),
			})),
		onSuccess: () => {
			toast.message(`Renamed folder to “${to}”`);
			onClose();
		},
		onError: (error, _path, undo) => {
			undo?.();
			toast.error(`Could not rename “${from}”`, {
				description: fileActionRefusal(error, "rename this folder"),
			});
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
	});
	const save = () => {
		if (to && to !== from) rename.mutate(to);
		else onClose();
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !rename.isPending && onClose()}
		>
			<DialogContent size="sm" showCloseButton={!rename.isPending}>
				<DialogHeader>
					<DialogTitle>Rename “{from}”</DialogTitle>
					<DialogDescription>
						Every file in this folder moves to the new name.
					</DialogDescription>
				</DialogHeader>
				<form
					id={formId}
					onSubmit={(event) => {
						event.preventDefault();
						save();
					}}
				>
					<Input
						aria-label="Folder name"
						autoFocus
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
				</form>
				{rename.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							{fileActionRefusal(rename.error, "rename this folder")}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={rename.isPending}
						onClick={onClose}
					>
						Cancel
					</Button>
					<Button loading={rename.isPending} disabled={!to} onClick={save}>
						Rename
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
