import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Folder, FolderPlus } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { SearchInput } from "@/components/kumo/search-input";
import { Radio } from "@/components/kumo/radio";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { reportFileMove } from "@/lib/file-move-undo";
import {
	applyFileSelection,
	describeFileRefusals,
} from "@/lib/output-batch-action";
import { osQueryKeys } from "@/lib/os-query-options";
import { workspaceOutputFoldersQueryOptions } from "@/lib/query-options/workspaces";
import {
	NO_FOLDER,
	normalizeFolderInput,
	patchWorkspaceOutputs,
	renamedFolderPath,
} from "./output-folder-helpers";

export { normalizeFolderInput, patchWorkspaceOutputs, renamedFolderPath };

/** Says which folder files went to, with an Undo back to their own folders. */
export function reportFolderMove(
	queryClient: QueryClient,
	{
		path,
		moved,
		total,
		problem,
	}: {
		path: string | null;
		moved: readonly {
			outputId: string;
			title: string;
			folderPath?: string | null;
		}[];
		total: number;
		problem?: string;
	},
) {
	const subject = problem
		? `${moved.length} of ${total} files`
		: moved.length === 1
			? `“${moved[0]!.title}”`
			: `${moved.length} files`;
	reportFileMove(
		queryClient,
		`Moved ${subject} to ${path ? `“${path}”` : `the ${NO_FOLDER}`}`,
		moved.map((file) => ({ ...file, from: file.folderPath ?? null })),
		(selection, folderPath) =>
			osApi.osWorkspaces.outputs.setFolder({ ...selection, folderPath }),
		problem,
	);
}

/**
 * Pick the workspace folder a file (or the selected files) moves to. The
 * choices are the root and every folder already in use; a "New folder" field
 * creates one by moving into it — folders only exist while a file names them.
 */
export function MoveToFolderDialog({
	workspaceId,
	files: fileOptions,
	folders: knownFolders,
	currentFolder,
	initialTarget = "",
	chooseFiles = false,
	onClose,
	onMoved,
}: {
	workspaceId: string;
	files: readonly {
		outputId: string;
		title: string;
		/** The folder it is in now, so a move can be undone. */
		folderPath: string | null;
	}[];
	/** Offer the supplied files as choices for a new folder. */
	chooseFiles?: boolean;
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
	const serverFolders = useQuery({
		...workspaceOutputFoldersQueryOptions(workspaceId),
		enabled: !chooseFiles,
	});
	const folders = useMemo(
		() =>
			[...new Set([...knownFolders, ...(serverFolders.data?.items ?? [])])]
				.filter((path) => path !== currentFolder)
				.sort((a, b) => a.localeCompare(b)),
		[knownFolders, serverFolders.data, currentFolder],
	);
	const [target, setTarget] = useState<string>(initialTarget);
	const [newFolder, setNewFolder] = useState("");
	const [pickedIds, setPickedIds] = useState(() => new Set<string>());
	const [filter, setFilter] = useState("");
	const query = filter.trim().normalize("NFC").toLowerCase();
	const visibleFiles = query
		? fileOptions.filter(({ title }) =>
				title.normalize("NFC").toLowerCase().includes(query),
			)
		: fileOptions;
	const files = chooseFiles
		? fileOptions.filter((file) => pickedIds.has(file.outputId))
		: fileOptions;
	const creatingNew = chooseFiles || target === "__new__";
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
			const result = await applyFileSelection(
				files,
				(selection) =>
					osApi.osWorkspaces.outputs.setFolder({
						...selection,
						folderPath: path,
					}),
				action,
			);
			if (!result.applied.length)
				throw new Error(describeFileRefusals(result.refusals));
			return result;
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
		onSuccess: ({ applied: moved, refusals }, path, undo) => {
			// A partial refusal leaves the list to the refetch rather than
			// guessing which rows the server kept.
			if (refusals.length) undo();
			reportFolderMove(queryClient, {
				path,
				moved,
				total: files.length,
				problem: refusals.length ? describeFileRefusals(refusals) : undefined,
			});
			setOpen(false);
			onMoved?.(moved, path);
		},
	});
	const canSave =
		files.length > 0 &&
		(creatingNew ? Boolean(folderPath) : Boolean(target)) &&
		folderPath !== currentFolder &&
		!move.isPending;
	const save = () => {
		if (canSave) move.mutate(folderPath);
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !move.isPending && setOpen(false)}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent size="sm" showCloseButton={!move.isPending}>
				<DialogHeader>
					<DialogTitle>
						{chooseFiles ? "New folder" : "Move to folder"}
					</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{chooseFiles
							? "Choose the files to move into this folder."
							: (single?.title ?? subject)}
					</DialogDescription>
				</DialogHeader>
				{chooseFiles ? (
					<fieldset className="min-w-0 space-y-2">
						<legend className="sr-only">Files to move</legend>
						{fileOptions.length > 4 && (
							<SearchInput
								aria-label="Filter files"
								placeholder="Filter files by name"
								value={filter}
								onChange={(event) => setFilter(event.target.value)}
							/>
						)}
						<Text as="p" role="label" aria-live="polite">
							{files.length} selected
						</Text>
						<div className="max-h-44 overflow-y-auto overscroll-contain rounded-lg border border-kumo-hairline p-1">
							{!visibleFiles.length && (
								<Text as="p" role="body" className="p-2">
									No matching files
								</Text>
							)}
							{visibleFiles.map(({ outputId, title }) => (
								<label
									key={outputId}
									className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md px-2 py-3 hover:bg-kumo-tint has-checked:bg-kumo-tint"
								>
									<span className="flex h-lh shrink-0 items-center">
										<Checkbox
											aria-label={title}
											checked={pickedIds.has(outputId)}
											disabled={move.isPending}
											onCheckedChange={(checked) => {
												setPickedIds((current) => {
													const next = new Set(current);
													if (checked) next.add(outputId);
													else next.delete(outputId);
													return next;
												});
												move.reset();
											}}
										/>
									</span>
									<Text as="span" role="body" className="min-w-0 wrap-anywhere">
										{title}
									</Text>
								</label>
							))}
						</div>
					</fieldset>
				) : (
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
							<Radio.Item
								value="__root__"
								label="Main Files list (no folder)"
							/>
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
				)}
				{!chooseFiles && serverFolders.isError && (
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
							autoFocus={!chooseFiles}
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
				{!chooseFiles && (
					<Text
						as="p"
						role="label"
						className="wrap-anywhere"
						aria-live="polite"
					>
						{target === "__root__"
							? `Destination: ${NO_FOLDER}`
							: folderPath
								? `Destination: ${folderPath}`
								: "Choose a destination folder."}
					</Text>
				)}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={move.isPending}
						onClick={() => setOpen(false)}
					>
						Cancel
					</Button>
					<Button loading={move.isPending} disabled={!canSave} onClick={save}>
						{move.isPending
							? "Moving…"
							: chooseFiles
								? "Create folder"
								: "Move"}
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
