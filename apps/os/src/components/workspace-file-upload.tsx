import { formatPercentPoints } from "@/lib/format";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { UploadSimple } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { WithTooltip } from "@/components/kumo/tooltip";
import { Text } from "@/components/kumo/text";
import { Surface } from "@/components/kumo/surface";
import { errorMessage } from "@/lib/orpc-error";
import { uploadWorkspaceFile } from "@/lib/workspace-file-upload";
import { osQuery } from "@/lib/os-query-options";
import {
	canvasOutputsQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";

const RECONCILIATION_RETRY_MS = 1_000;

/** Reloads every list that shows a workspace's files after one is added. */
export async function refreshWorkspaceFileLists(
	queryClient: QueryClient,
	workspaceId: string,
) {
	try {
		// The Files rows need the uploaded type before the output appears.
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			}),
			queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.library.key(),
			}),
		]);
	} finally {
		await queryClient.invalidateQueries({
			queryKey: canvasOutputsQueryOptions(workspaceId).queryKey,
		});
	}
}

type FileUpload = {
	id: number;
	workspaceId: string;
	name: string;
	status: "Queued" | "Saving…" | `Uploading ${string}`;
	cancel: () => void;
};

/** One queue and one picker for the Files pane, its New menu, or Overview. */
export function useWorkspaceFileUploads(workspaceId: string | null) {
	const queryClient = useQueryClient();
	const input = useRef<HTMLInputElement>(null);
	const nextId = useRef(0);
	const queue = useRef(Promise.resolve());
	const [uploads, setUploads] = useState<FileUpload[]>([]);
	const [dragging, setDragging] = useState(false);
	const depth = useRef(0);
	const resetDrag = () => {
		depth.current = 0;
		setDragging(false);
	};
	const addFiles = (files: File[]) => {
		if (!workspaceId) return;
		for (const file of files) {
			const id = ++nextId.current;
			const controller = new AbortController();
			const { signal } = controller;
			let saving = false;
			const remove = () =>
				setUploads((items) => items.filter((item) => item.id !== id));
			const cancel = () => {
				if (saving) return;
				controller.abort();
				remove();
			};
			setUploads((items) => [
				...items,
				{ id, workspaceId, name: file.name, cancel, status: "Queued" },
			]);
			const update = (status: FileUpload["status"]) => {
				setUploads((items) =>
					items.map((item) => (item.id === id ? { ...item, status } : item)),
				);
			};
			queue.current = queue.current.then(async () => {
				if (signal.aborted) return;
				update(`Uploading ${formatPercentPoints(0)}`);
				try {
					const result = await uploadWorkspaceFile(
						workspaceId,
						file,
						(percent) => update(`Uploading ${formatPercentPoints(percent)}`),
						{
							document: true,
							signal,
							onSaving: () => {
								saving = true;
								update("Saving…");
							},
						},
					);
					toast.success(`Uploaded ${result.resource.name}`);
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
						.finally(remove);
				} catch (error) {
					if (!signal.aborted) {
						toast.error(`Could not upload ${file.name}`, {
							description: errorMessage(error, "File upload failed."),
						});
					}
					remove();
				}
			});
		}
	};
	const accepts = (event: DragEvent) =>
		workspaceId && event.dataTransfer.types.includes("Files");
	const activeUploads = uploads.filter(
		(item) => item.workspaceId === workspaceId,
	);
	return {
		pick: () => input.current?.click(),
		picker: (
			<input
				ref={input}
				type="file"
				multiple
				className="hidden"
				aria-label="Upload workspace files"
				onChange={(event) => {
					addFiles(Array.from(event.currentTarget.files ?? []));
					event.currentTarget.value = "";
				}}
			/>
		),
		progress: activeUploads.length > 0 && (
			<ul
				aria-label="File uploads"
				className="m-0 max-h-40 list-none space-y-1 overflow-y-auto px-2 py-1"
			>
				{activeUploads.map((item) => (
					<li key={item.id} className="flex items-center justify-between gap-1">
						<div className="min-w-0">
							<Text
								as="p"
								role="label"
								className="m-0 truncate"
								title={item.name}
							>
								{item.name}
							</Text>
							<Text
								as="p"
								role="label"
								tone="secondary"
								className="m-0"
								aria-live="polite"
							>
								{item.status}
							</Text>
						</div>
						{item.status !== "Saving…" && (
							<Button
								size="sm"
								variant="ghost"
								aria-label={`Cancel upload of ${item.name}`}
								onClick={item.cancel}
							>
								Cancel
							</Button>
						)}
					</li>
				))}
			</ul>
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
				addFiles(Array.from(event.dataTransfer.files));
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
	const queryClient = useQueryClient();
	useEffect(() => {
		setProgress(null);
	}, [workspaceId]);
	const refresh = () => refreshWorkspaceFileLists(queryClient, workspaceId);
	async function upload(file: File) {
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
				{ document: latest.current.document },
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
			if (input.current) input.current.value = "";
		}
	}
	const buttonLabel =
		progress === null ? label : `Uploading ${formatPercentPoints(progress)}`;
	const picker = (
		<input
			ref={input}
			type="file"
			className="hidden"
			aria-label="Upload workspace file"
			onChange={(event) => {
				const file = event.currentTarget.files?.[0];
				if (file) void upload(file);
			}}
		/>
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
					{progress === 100
						? "Saving file…"
						: progress === null
							? ""
							: buttonLabel}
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
					{progress === 100
						? "Saving file…"
						: `Uploading ${formatPercentPoints(progress)}`}
				</Text>
			) : null}
		</div>
	);
}
