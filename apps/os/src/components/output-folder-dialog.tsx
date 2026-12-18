import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Folder, FolderPlus } from "@phosphor-icons/react";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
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
import { Text } from "@/components/kumo/text";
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
	currentFolder,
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
	currentFolder?: string | null;
	onClose: () => void;
	onMoved?: (
		files: readonly { outputId: string; title: string }[],
		folderPath: string | null,
	) => void;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(true);
	// The server's list covers folders the loaded files do not show.
	const serverFolders = useQuery(
		workspaceOutputFoldersQueryOptions(workspaceId),
	);
	const folders = useMemo(
		() =>
			[...new Set([...knownFolders, ...(serverFolders.data?.items ?? [])])]
				.filter((path) => path !== currentFolder)
				.sort((a, b) => a.localeCompare(b)),
		[knownFolders, serverFolders.data, currentFolder],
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
			setOpen(false);
			onMoved?.(moved, path);
		},
	});
	const save = () => {
		if (
			!target ||
			move.isPending ||
			(creatingNew && !folderPath) ||
			folderPath === currentFolder
		)
			return;
		move.mutate(folderPath);
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !move.isPending && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent size="sm" showCloseButton={!move.isPending}>
				<DialogHeader>
					<DialogTitle>Move to folder</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{single?.title ?? subject}
					</DialogDescription>
				</DialogHeader>
				<Radio.Group
					legend="Destination folder"
					className="min-w-0 [&_[data-kumo-part=items]]:max-h-64 [&_[data-kumo-part=items]]:overflow-y-auto"
					value={target}
					onValueChange={(value) => {
						setTarget(value);
						move.reset();
					}}
					disabled={move.isPending}
				>
					{currentFolder !== null && (
						<Radio.Item value="__root__" label="Workspace root (no folder)" />
					)}
					{folders.map((path) => (
						<Radio.Item
							key={path}
							value={path}
							label={
								<span className="flex min-w-0 items-start gap-1.5">
									<span className="flex h-lh shrink-0 items-center">
										<Folder size={14} aria-hidden />
									</span>
									<span className="wrap-anywhere">{path}</span>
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
				{serverFolders.isError && (
					<LoadError
						title="Could not load all folders"
						help="You can still choose a folder shown here or enter a new name."
						onRetry={() => serverFolders.refetch()}
						retrying={serverFolders.isFetching}
					/>
				)}
				{creatingNew ? (
					<form
						onSubmit={(event) => {
							event.preventDefault();
							save();
						}}
					>
						<Input
							label="New folder name"
							autoFocus
							disabled={move.isPending}
							placeholder="Use / to create subfolders"
							value={newFolder}
							onChange={(event) => {
								setNewFolder(event.target.value);
								move.reset();
							}}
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
				<Text as="p" role="label" className="wrap-anywhere" aria-live="polite">
					{target === "__root__"
						? "Destination: Workspace root"
						: folderPath
							? `Destination: ${folderPath}`
							: "Choose a destination folder."}
				</Text>
				<DialogFooter>
					<Button
						variant="outline"
						disabled={move.isPending}
						onClick={() => setOpen(false)}
					>
						Cancel
					</Button>
					<Button
						loading={move.isPending}
						disabled={
							!target ||
							move.isPending ||
							(creatingNew && !folderPath) ||
							folderPath === currentFolder
						}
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
	const [open, setOpen] = useState(true);
	const [name, setName] = useState(from.split("/").pop() ?? from);
	const parent = from.includes("/")
		? from.slice(0, from.lastIndexOf("/"))
		: null;
	const to = normalizeFolderInput(name)
		? normalizeFolderInput(parent ? `${parent}/${name}` : name)
		: null;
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
			setOpen(false);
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
		if (to && to !== from && !rename.isPending) rename.mutate(to);
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !rename.isPending && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent size="sm" showCloseButton={!rename.isPending}>
				<DialogHeader>
					<DialogTitle>Rename folder</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{from}
					</DialogDescription>
				</DialogHeader>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						save();
					}}
				>
					<Input
						label="Folder name"
						autoFocus
						disabled={rename.isPending}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
				</form>
				{to && to !== from && (
					<Text as="p" role="label" className="wrap-anywhere">
						New path: {to}
					</Text>
				)}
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
						onClick={() => setOpen(false)}
					>
						Cancel
					</Button>
					<Button
						loading={rename.isPending}
						disabled={!to || to === from}
						onClick={save}
					>
						Rename
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
