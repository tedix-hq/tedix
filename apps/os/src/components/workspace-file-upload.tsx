import { formatPercentPoints } from "@/lib/format";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { UploadSimple, X } from "@phosphor-icons/react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { WithTooltip } from "@/components/kumo/tooltip";
import { Text } from "@/components/kumo/text";
import { Surface } from "@/components/kumo/surface";
import { errorMessage } from "@/lib/orpc-error";
import {
	holdPageForUpload,
	isWorkspaceZip,
	resumeOnReconnect,
	uploadProblem,
	uploadUnanswered,
	uploadWorkspaceFile,
	WAITING_FOR_CONNECTION,
} from "@/lib/workspace-file-upload";
import {
	canPickFolder,
	droppedFolderFiles,
	type FolderFile,
	pickedFolderFiles,
} from "@/lib/folder-files";
import { osQuery } from "@/lib/os-query-options";
import { WorkspaceFileMetadataSchema } from "@tedix/api-contract/schemas/workspace-files";
import {
	canvasOutputsQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { workspaceUploadedFiles } from "@/lib/workspace-output-editors";
import { canEditOutputs } from "@/lib/output-navigation";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useArchiveWorkspaceItems } from "@/lib/workspace-item-archive";
import { useWorkspaceRole } from "@/lib/workspace-view-only";
import { WorkspaceZipDialog } from "./workspace-zip-dialog";

const RECONCILIATION_RETRY_MS = 1_000;

/** Refresh the uploaded resource, then the file lists and revision readers. */
export async function refreshWorkspaceFileLists(
	queryClient: QueryClient,
	workspaceId: string,
) {
	try {
		// The Files rows need the uploaded type before the output appears.
		await queryClient.invalidateQueries({
			queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
		});
	} finally {
		await queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.outputs.key(),
		});
	}
}

type FileUpload = UploadChoice & {
	id: number;
	/** Missing while its name is still being looked up. */
	selection?: Selection;
	workspaceId: string;
	status:
		| "Queued"
		| "Saving…"
		| "Uploaded"
		| `Uploading ${string}`
		| typeof WAITING_FOR_CONNECTION;
	/** Its bytes arrived, so it can no longer be cancelled. */
	saving?: boolean;
	/** Why it was not uploaded. The row stays until someone retries or removes it. */
	failure?: string;
	cancel: () => void;
};

const uploadPath = ({ file, folderPath }: FolderFile) =>
	folderPath ? `${folderPath}/${file.name}` : file.name;

/** A finished upload; a new version has no Undo, its file was there before. */
type Uploaded = { name: string; outputId?: string; newVersion: boolean };

/**
 * Files chosen together. Another choice can upload at the same time, so each
 * has its own message, and its Undo reaches only its own files.
 */
type Selection = {
	/** The top folder all its files go to. */
	folder?: string;
	open: number;
	uploaded: Uploaded[];
	failed: { name: string; reason: string }[];
};

/** As long as an archive can be undone. */
const UNDO_MS = 10_000;

type UploadChoice = FolderFile & {
	versionOfOutputId?: string;
};

async function findUploadVersions(
	queryClient: QueryClient,
	workspaceId: string,
	files: FolderFile[],
): Promise<UploadChoice[]> {
	const [outputs, resources] = await Promise.all([
		queryClient.fetchQuery(canvasOutputsQueryOptions(workspaceId)),
		queryClient.fetchQuery(workspaceResourcesQueryOptions(workspaceId)),
	]);
	const uploads = workspaceUploadedFiles(resources.items);
	const byFolderAndName = new Map<string, (typeof outputs.items)[number]>();
	for (const output of outputs.items) {
		if (output.status !== "active" || !uploads.has(output.id)) continue;
		const key = JSON.stringify([
			output.folderPath?.normalize("NFC") ?? null,
			output.title.normalize("NFC"),
		]);
		const match = byFolderAndName.get(key);
		if (!match || output.updatedAt > match.updatedAt)
			byFolderAndName.set(key, output);
	}
	return files.map((item) => {
		const filename = WorkspaceFileMetadataSchema.shape.filename.parse(
			item.file.name,
		);
		const target = byFolderAndName.get(
			JSON.stringify([item.folderPath?.normalize("NFC") ?? null, filename]),
		);
		const own = uploadUnanswered(workspaceId, item.file, item.folderPath);
		return { ...item, versionOfOutputId: own ? undefined : target?.id };
	});
}

function UploadConflictDialog({
	files,
	onChoose,
}: {
	files: UploadChoice[];
	onChoose: (choice: "version" | "copy" | "cancel") => void;
}) {
	const matches = files.filter((file) => file.versionOfOutputId);
	return (
		<Dialog
			open={matches.length > 0}
			onOpenChange={(open) => !open && onChoose("cancel")}
		>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>
						{matches.length === 1
							? "A file with this name already exists"
							: "Files with these names already exist"}
					</DialogTitle>
					<DialogDescription>
						Choose what to do for all matching files. A new version keeps the
						existing file and its links.
					</DialogDescription>
				</DialogHeader>
				<ul className="max-h-32 overflow-y-auto break-all">
					{matches.map((file, index) => (
						<li key={index}>{uploadPath(file)}</li>
					))}
				</ul>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onChoose("cancel")}>
						Cancel
					</Button>
					<Button variant="outline" onClick={() => onChoose("copy")}>
						Keep both
					</Button>
					<Button onClick={() => onChoose("version")}>New version</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** Each small file takes a few seconds, nearly all of it waiting. */
const PARALLEL_UPLOADS = 4;

/** One queue and one picker for the Files pane, its New menu, or Overview. */
export function useWorkspaceFileUploads(
	workspaceId: string | null,
	options?: {
		keepCompleted?: boolean;
		onStarted?: () => void;
		onUploaded?: (outputId: string) => void;
	},
) {
	const queryClient = useQueryClient();
	const input = useRef<HTMLInputElement>(null);
	const folderInput = useRef<HTMLInputElement>(null);
	const nextId = useRef(0);
	const queue = useRef<(() => Promise<void>)[]>([]);
	const running = useRef(0);
	const takeBack = useArchiveWorkspaceItems(() => {});
	const [uploads, setUploads] = useState<FileUpload[]>([]);
	const [batches, setBatches] = useState<
		{ workspaceId: string; files: UploadChoice[] }[]
	>([]);
	const batch = batches.find((item) => item.workspaceId === workspaceId);
	const [zips, setZips] = useState<{ workspaceId: string; file: File }[]>([]);
	const [checkingZipUploads, setCheckingZipUploads] = useState(false);
	const zip = zips.find((item) => item.workspaceId === workspaceId);
	const zipLookup = useRef<AbortController | null>(null);
	useEffect(() => () => zipLookup.current?.abort(), [workspaceId]);
	const currentWorkspace = useRef(workspaceId);
	currentWorkspace.current = workspaceId;
	const [dragging, setDragging] = useState(false);
	const depth = useRef(0);
	const resetDrag = () => {
		depth.current = 0;
		setDragging(false);
	};
	const remove = (id: number) =>
		setUploads((items) => items.filter((item) => item.id !== id));
	/** One message for everything that was chosen together. */
	const report = ({ folder, uploaded, failed }: Selection) => {
		const added = uploaded.flatMap(({ name, outputId, newVersion }) =>
			outputId && workspaceId && !newVersion
				? [{ title: name, outputId, workspaceId }]
				: [],
		);
		if (failed.length > 0)
			toast.error(
				failed.length === 1
					? `Could not upload ${failed[0]!.name}`
					: `Could not upload ${failed.length} files`,
				{
					description:
						failed.length === 1
							? failed[0]!.reason
							: "They stay listed with the reason.",
				},
			);
		// Last, so it lies on top and its Undo can be reached.
		if (uploaded.length > 0) {
			const id = toast.success(
				uploaded.length === 1
					? `Uploaded ${uploaded[0]!.name}`
					: `Uploaded ${uploaded.length} files${folder ? ` to ${folder}` : ""}`,
				added.length
					? {
							duration: UNDO_MS,
							description:
								added.length < uploaded.length
									? "Undo takes back the new files, not the new versions."
									: undefined,
							actions: [
								{
									children: "Undo",
									onClick: () => {
										toast.dismiss(id);
										takeBack.mutate(added);
									},
								},
							],
						}
					: undefined,
			);
		}
	};
	const startNext = () => {
		while (running.current < PARALLEL_UPLOADS) {
			const next = queue.current.shift();
			if (!next) break;
			running.current += 1;
			void next().finally(() => {
				running.current -= 1;
				startNext();
			});
		}
	};
	const addFiles = (files: UploadChoice[]) => {
		if (!workspaceId || files.length === 0) return;
		options?.onStarted?.();
		const topFolder = (item: UploadChoice) => item.folderPath?.split("/")[0];
		const folder = topFolder(files[0]!);
		const selection: Selection = {
			folder: files.every((item) => topFolder(item) === folder)
				? folder
				: undefined,
			open: files.length,
			uploaded: [],
			failed: [],
		};
		for (const { file, folderPath, versionOfOutputId } of files) {
			const id = ++nextId.current;
			const controller = new AbortController();
			const { signal } = controller;
			let saving = false;
			const cancel = () => {
				if (saving) return;
				controller.abort();
				remove(id);
			};
			setUploads((items) => [
				...items,
				{
					id,
					selection,
					workspaceId,
					file,
					folderPath,
					versionOfOutputId,
					cancel,
					status: "Queued",
				},
			]);
			const update = (change: Partial<FileUpload>) =>
				setUploads((items) =>
					items.map((item) => (item.id === id ? { ...item, ...change } : item)),
				);
			const upload = async () => {
				if (signal.aborted) return;
				// What the row goes back to when a lost connection returns.
				let status: FileUpload["status"] = `Uploading ${formatPercentPoints(0)}`;
				const show = (next: FileUpload["status"]) => {
					status = next;
					update({ status, saving });
				};
				show(status);
				try {
					const result = await uploadWorkspaceFile(
						workspaceId,
						file,
						(percent) => {
							saving = false;
							show(`Uploading ${formatPercentPoints(percent)}`);
						},
						{
							document: true,
							folderPath,
							versionOfOutputId,
							signal,
							onSaving: () => {
								saving = true;
								show("Saving…");
							},
							onWaiting: (waiting) =>
								update({
									status: waiting ? WAITING_FOR_CONNECTION : status,
								}),
						},
					);
					selection.uploaded.push({
						name: result.resource.name,
						outputId: result.outputId,
						newVersion: Boolean(versionOfOutputId),
					});
					if (options?.keepCompleted)
						update({ status: "Uploaded", saving: false });
					const refresh = () =>
						refreshWorkspaceFileLists(queryClient, workspaceId);
					// Keep the pending row until the file list has caught up.
					void refresh()
						.catch(() => {
							setTimeout(
								() => void refresh().catch(() => {}),
								RECONCILIATION_RETRY_MS,
							);
						})
						.finally(() => {
							if (!options?.keepCompleted) remove(id);
						});
					if (result.outputId) options?.onUploaded?.(result.outputId);
				} catch (error) {
					if (signal.aborted) return;
					const reason = errorMessage(error, "File upload failed.");
					selection.failed.push({ name: file.name, reason });
					update({ failure: reason, saving: false });
				}
			};
			queue.current.push(() =>
				upload().finally(() => {
					selection.open -= 1;
					if (selection.open === 0) report(selection);
				}),
			);
		}
		startNext();
	};
	/**
	 * Look for files of the same name, waiting for a connection if there is
	 * none; the waiting files are listed and can be taken off meanwhile.
	 */
	const lookUp = async (
		workspaceId: string,
		files: FolderFile[],
		signal?: AbortSignal,
	) => {
		const cancelled = new Set<FolderFile>();
		const rows = new Map(files.map((item) => [++nextId.current, item]));
		const unlist = () =>
			setUploads((items) => items.filter((item) => !rows.has(item.id)));
		let release: (() => void) | undefined;
		const list = () => {
			release ??= holdPageForUpload();
			unlist();
			setUploads((items) => [
				...items,
				...[...rows]
					.filter(([, item]) => !cancelled.has(item))
					.map<FileUpload>(([id, item]) => ({
						...item,
						id,
						workspaceId,
						status: WAITING_FOR_CONNECTION,
						cancel: () => {
							cancelled.add(item);
							remove(id);
						},
					})),
			]);
		};
		try {
			const choices = await resumeOnReconnect(
				() => {
					// Queries pause without a connection, so do not start one.
					if (!navigator.onLine) throw new TypeError("Failed to fetch");
					return findUploadVersions(queryClient, workspaceId, files);
				},
				{ signal, onWaiting: (waiting) => waiting && list() },
			);
			signal?.throwIfAborted();
			return choices.filter((_, index) => !cancelled.has(files[index]!));
		} finally {
			unlist();
			release?.();
		}
	};
	const prepareBatch = async (files: FolderFile[], signal?: AbortSignal) => {
		if (!workspaceId || files.length === 0) return;
		try {
			const choices = await lookUp(workspaceId, files, signal);
			if (currentWorkspace.current !== workspaceId) return;
			if (choices.some((item) => item.versionOfOutputId))
				setBatches((pending) => [...pending, { workspaceId, files: choices }]);
			else addFiles(choices);
		} catch (error) {
			if (signal?.aborted) return;
			toast.error("Could not check for files with the same name", {
				description: errorMessage(error, "Try again."),
			});
		}
	};
	const chooseFiles = async (files: FolderFile[], signal?: AbortSignal) => {
		if (
			!workspaceId ||
			currentWorkspace.current !== workspaceId ||
			signal?.aborted
		)
			return;
		const ordinary: FolderFile[] = [];
		const archives: typeof zips = [];
		for (const item of files) {
			if (!item.folderPath && isWorkspaceZip(item.file.name))
				archives.push({ workspaceId, file: item.file });
			else ordinary.push(item);
		}
		await prepareBatch(ordinary, signal);
		if (
			archives.length &&
			currentWorkspace.current === workspaceId &&
			!signal?.aborted
		)
			setZips((pending) => [...pending, ...archives]);
	};
	const retry = (items: FileUpload[]) => {
		for (const item of items) remove(item.id);
		// Files chosen apart stay apart, so each Undo keeps its own files.
		for (const selection of new Set(items.map((item) => item.selection)))
			addFiles(items.filter((item) => item.selection === selection));
	};
	const accepts = (event: DragEvent) =>
		workspaceId && event.dataTransfer.types.includes("Files");
	const activeUploads = uploads.filter(
		(item) => item.workspaceId === workspaceId,
	);
	const failedUploads = activeUploads.filter((item) => item.failure);
	const retryableUploads = failedUploads.filter(
		(item) => !uploadProblem(item.file),
	);
	const completedUploads = activeUploads.filter(
		(item) => item.status === "Uploaded",
	).length;
	const openUploads =
		activeUploads.length - failedUploads.length - completedUploads;
	return {
		prepareBatch: chooseFiles,
		conflictPending: Boolean(batch || zip || checkingZipUploads),
		pick: () => input.current?.click(),
		/** Missing where the browser cannot choose a folder. */
		pickFolder: canPickFolder()
			? () => folderInput.current?.click()
			: undefined,
		picker: (
			<>
				<UploadConflictDialog
					files={batch?.files ?? []}
					onChoose={(choice) => {
						if (!batch) return;
						setBatches((pending) => pending.filter((item) => item !== batch));
						if (choice === "version") addFiles(batch.files);
						if (choice === "copy")
							addFiles(
								batch.files.map(({ file, folderPath }) => ({
									file,
									folderPath,
								})),
							);
					}}
				/>
				<WorkspaceZipDialog
					file={!batch && !checkingZipUploads ? zip?.file : undefined}
					onChoose={(files) => {
						if (!zip || batch || zipLookup.current) return;
						setZips((pending) => pending.filter((item) => item !== zip));
						if (!files.length) return;
						const controller = new AbortController();
						zipLookup.current = controller;
						setCheckingZipUploads(true);
						void prepareBatch(files, controller.signal).finally(() => {
							zipLookup.current = null;
							setCheckingZipUploads(false);
						});
					}}
				/>
				<input
					ref={input}
					type="file"
					multiple
					className="hidden"
					aria-label="Upload workspace files"
					onChange={(event) => {
						void chooseFiles(
							pickedFolderFiles(event.currentTarget.files ?? []),
						);
						event.currentTarget.value = "";
					}}
				/>
				<input
					ref={folderInput}
					type="file"
					multiple
					webkitdirectory=""
					className="hidden"
					aria-label="Upload a folder of files"
					onChange={(event) => {
						void prepareBatch(
							pickedFolderFiles(event.currentTarget.files ?? []),
						);
						event.currentTarget.value = "";
					}}
				/>
			</>
		),
		/** Files still on their way; a failed one is not. */
		uploading: openUploads > 0,
		progress: activeUploads.length > 0 && (
			<section aria-label="File uploads">
				{activeUploads.length > 1 ? (
					<div className="flex min-h-9 items-center justify-between gap-1 px-2">
						<Text as="p" role="label" className="m-0" aria-live="polite">
							{[
								openUploads > 0 && `${openUploads} uploading`,
								completedUploads > 0 && `${completedUploads} uploaded`,
								failedUploads.length > 0 &&
									`${failedUploads.length} not uploaded`,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
						{openUploads > 0 ? (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => {
									for (const item of activeUploads)
										if (!item.failure && item.status !== "Uploaded")
											item.cancel();
								}}
							>
								Cancel all
							</Button>
						) : retryableUploads.length > 0 ? (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => retry(retryableUploads)}
							>
								Try failed uploads again
							</Button>
						) : null}
					</div>
				) : null}
				<ul className="m-0 max-h-40 list-none space-y-1 overflow-y-auto px-2 py-1">
					{/* Failures lead, so a long list never hides one. */}
					{[...failedUploads, ...activeUploads.filter((i) => !i.failure)].map(
						(item) => (
							<li
								key={item.id}
								className="flex items-center justify-between gap-1"
							>
								<div className="min-w-0">
									<Text
										as="p"
										role="label"
										className="m-0 truncate"
										title={uploadPath(item)}
									>
										{uploadPath(item)}
									</Text>
									<Text
										as="p"
										role="label"
										tone={item.failure ? "error" : "secondary"}
										className="m-0 wrap-anywhere"
										aria-live="polite"
									>
										{item.failure ?? item.status}
									</Text>
								</div>
								{item.failure ? (
									<div className="flex shrink-0">
										{uploadProblem(item.file) ? null : (
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Upload ${item.file.name} again`}
												onClick={() => retry([item])}
											>
												Retry
											</Button>
										)}
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label={`Remove ${item.file.name} from this list`}
											onClick={() => remove(item.id)}
										>
											<X size={14} aria-hidden="true" />
										</Button>
									</div>
								) : !item.saving && item.status !== "Uploaded" ? (
									<Button
										size="sm"
										variant="ghost"
										aria-label={`Cancel upload of ${item.file.name}`}
										onClick={item.cancel}
									>
										Cancel
									</Button>
								) : null}
							</li>
						),
					)}
				</ul>
			</section>
		),
		dropHandlers: {
			onDragEnter: (event: DragEvent) => {
				if (!accepts(event)) return;
				event.preventDefault();
				depth.current += 1;
				setDragging(true);
			},
			onDragOver: (event: DragEvent) => {
				if (!accepts(event)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
				setDragging(true);
			},
			onDragLeave: () => {
				depth.current = Math.max(0, depth.current - 1);
				if (depth.current === 0) setDragging(false);
			},
			onDragEnd: resetDrag,
			onDrop: (event: DragEvent) => {
				if (!accepts(event)) return;
				event.preventDefault();
				event.stopPropagation();
				resetDrag();
				void droppedFolderFiles(event.dataTransfer).then(chooseFiles, () =>
					toast.error("Could not read the dropped folder", {
						description: "Choose New, then Upload folder.",
					}),
				);
			},
		},
		dropOverlay: dragging && workspaceId && (
			<Surface
				role="status"
				className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-lg border-2 border-dashed border-kumo-brand p-4 text-center"
			>
				<Text role="body" className="m-0 flex items-center gap-2">
					<UploadSimple size={20} aria-hidden="true" />
					Drop files to upload
				</Text>
			</Surface>
		),
	};
}

/**
 * `compact` is the icon button in the chat message box. Its label and
 * tooltip carry the progress.
 */
export function WorkspaceFileUpload({
	workspaceId,
	onUploaded,
	compact,
	document = true,
	label = "Upload file",
}: {
	workspaceId: string;
	onUploaded?: (file: { outputId: string; name: string; url: string }) => void;
	compact?: boolean;
	/** Publish the file as a document Output; false retains it on the resource alone. */
	document?: boolean;
	label?: string;
}) {
	const input = useRef<HTMLInputElement>(null);
	const busyRef = useRef(false);
	const latest = useRef({ workspaceId, onUploaded, document });
	latest.current = { workspaceId, onUploaded, document };
	const [progress, setProgress] = useState<number | null>(null);
	const [waiting, setWaiting] = useState(false);
	const [matching, setMatching] = useState<UploadChoice[]>([]);
	const queryClient = useQueryClient();
	const role = useWorkspaceRole(document ? workspaceId : null);
	const authority = useOsOperationalContext().data?.authority;
	useEffect(() => {
		setProgress(null);
		setWaiting(false);
		setMatching([]);
	}, [workspaceId]);
	const refresh = () => refreshWorkspaceFileLists(queryClient, workspaceId);
	async function upload(file: File, versionOfOutputId?: string) {
		if (busyRef.current) return;
		busyRef.current = true;
		const current = () => latest.current.workspaceId === workspaceId;
		setProgress(0);
		try {
			const result = await uploadWorkspaceFile(
				workspaceId,
				file,
				(percent) => {
					if (current()) setProgress(percent);
				},
				{
					document: latest.current.document,
					versionOfOutputId,
					onWaiting: (next) => {
						if (current()) setWaiting(next);
					},
				},
			);
			toast.success(`Uploaded ${result.resource.name}`);
			if (current()) {
				try {
					await refresh();
				} catch {
					setTimeout(() => {
						if (latest.current.workspaceId === workspaceId)
							void refresh().catch(() => {});
					}, RECONCILIATION_RETRY_MS);
				}
				if (result.outputId)
					latest.current.onUploaded?.({
						outputId: result.outputId,
						name: result.resource.name,
						url: `/outputs/${result.outputId}`,
					});
			}
		} catch (error) {
			toast.error(`Could not upload ${file.name}`, {
				description: errorMessage(error, "File upload failed."),
			});
		} finally {
			busyRef.current = false;
			setProgress(null);
			setWaiting(false);
			if (input.current) input.current.value = "";
		}
	}
	const state =
		progress === null
			? null
			: waiting
				? WAITING_FOR_CONNECTION
				: `Uploading ${formatPercentPoints(progress)}`;
	const buttonLabel = state ?? label;
	async function chooseFile(file: File) {
		if (
			!document ||
			role !== "build" ||
			!canEditOutputs(authority?.permissions)
		)
			return upload(file);
		try {
			const choices = await findUploadVersions(queryClient, workspaceId, [
				{ file },
			]);
			if (latest.current.workspaceId !== workspaceId) return;
			if (choices[0]?.versionOfOutputId) setMatching(choices);
			else await upload(file);
		} catch (error) {
			toast.error("Could not check for files with the same name", {
				description: errorMessage(error, "Choose the file again to retry."),
			});
		}
	}
	const picker = (
		<>
			<input
				ref={input}
				type="file"
				className="hidden"
				aria-label="Upload workspace file"
				onChange={(event) => {
					const file = event.currentTarget.files?.[0];
					event.currentTarget.value = "";
					if (file) void chooseFile(file);
				}}
			/>
			<UploadConflictDialog
				files={matching}
				onChoose={(choice) => {
					const target = matching[0];
					setMatching([]);
					if (target && choice !== "cancel")
						void upload(
							target.file,
							choice === "version" ? target.versionOfOutputId : undefined,
						);
				}}
			/>
		</>
	);
	if (compact)
		return (
			<>
				{picker}
				<WithTooltip label={buttonLabel}>
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						className="text-kumo-subtle"
						aria-label={buttonLabel}
						disabled={progress !== null}
						onClick={() => input.current?.click()}
						icon={<UploadSimple size={16} aria-hidden="true" />}
					/>
				</WithTooltip>
				<span className="sr-only" aria-live="polite">
					{progress === 100 && !waiting ? "Saving file…" : (state ?? "")}
				</span>
			</>
		);
	return (
		<div className="grid min-w-0 gap-1">
			{picker}
			<Button
				type="button"
				size="sm"
				variant="outline"
				disabled={progress !== null}
				onClick={() => input.current?.click()}
			>
				{buttonLabel}
			</Button>
			{progress !== null ? (
				<Text as="p" role="label" aria-live="polite">
					{progress === 100 && !waiting ? "Saving file…" : state}
				</Text>
			) : null}
		</div>
	);
}
