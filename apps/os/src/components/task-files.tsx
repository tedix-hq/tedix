import { Paperclip } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	TASK_FILE_PROVIDER,
	type TaskFile,
	TaskFileSchema,
} from "@tedix/api-contract/schemas/task-files";
import { useState } from "react";
import { ChatPreviewImage } from "@/components/chat-image-preview";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { TaskFilePicker } from "@/components/task-file-picker";
import {
	FilePreviewContent,
	IMAGE_MIME_TYPES,
} from "@/components/workspace-file-preview";
import { osApi } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { usePickedTaskFiles } from "@/lib/use-picked-task-files";
import { FILE_LINK_FRESH_MS } from "@/lib/workspace-file-link";
import { germanCopy } from "@/shared/os-copy-de";

/** The photos and files on a task, and the way to add more. */
export function TaskFilesSection({ itemId }: { itemId: string }) {
	const client = useQueryClient();
	const sources = useQuery({
		...osQuery.workItems.listWorkItemSources.queryOptions({
			input: { workItemId: itemId, provider: TASK_FILE_PROVIDER, limit: 500 },
		}),
		meta: LIVE_QUERY_META,
		retry: false,
	});
	const files = (sources.data?.data ?? [])
		.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
		.flatMap((source) => {
			const file = TaskFileSchema.safeParse({
				...source.metadata,
				fileId: source.externalId,
				filename: source.title,
			});
			return file.success ? [file.data] : [];
		});
	const picked = usePickedTaskFiles();
	const upload = useMutation({
		mutationFn: () => picked.uploadTo(itemId),
		onSuccess: async ({ failed }) => {
			if (!failed.length) picked.clear();
			await client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	const title = germanCopy("Photos and files", "Fotos und Dateien");
	return (
		<PageSection aria-label={title}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{sources.isError ? (
				<LoadError
					title={germanCopy(
						"Could not load the files",
						"Die Dateien konnten nicht geladen werden",
					)}
					error={sources.error}
					onRetry={() => void sources.refetch()}
					retrying={sources.isFetching}
				/>
			) : (
				<TaskFileList itemId={itemId} files={files} />
			)}
			<form
				className="grid min-w-0 gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					if (!upload.isPending) upload.mutate();
				}}
			>
				<TaskFilePicker files={picked} disabled={upload.isPending} />
				{picked.picked.length ? (
					<>
						<Text role="caption" tone="secondary">
							{germanCopy(
								"Everyone who can open this task can open its files.",
								"Alle, die diese Aufgabe öffnen können, können auch ihre Dateien öffnen.",
							)}
						</Text>
						<Button
							type="submit"
							className="justify-self-start pointer-coarse:min-h-11"
							loading={upload.isPending}
							disabled={upload.isPending}
						>
							{upload.data?.failed.length
								? germanCopy("Try again", "Erneut versuchen")
								: germanCopy("Add to task", "Zur Aufgabe hinzufügen")}
						</Button>
					</>
				) : null}
			</form>
		</PageSection>
	);
}

/** Pictures show small; any file opens larger when tapped. */
export function TaskFileList({
	itemId,
	files,
}: {
	itemId: string;
	files: readonly TaskFile[];
}) {
	const [opened, setOpened] = useState<TaskFile | null>(null);
	if (!files.length) return null;
	return (
		<>
			<ul
				aria-label={germanCopy("Files", "Dateien")}
				className="m-0 flex min-w-0 list-none flex-wrap items-end gap-3 p-0"
			>
				{files.map((file) => (
					<li key={file.fileId} className="min-w-0 max-w-full">
						<TaskFileTile
							itemId={itemId}
							file={file}
							onOpen={() => setOpened(file)}
						/>
					</li>
				))}
			</ul>
			<Dialog
				open={opened !== null}
				onOpenChange={(open) => !open && setOpened(null)}
			>
				{opened ? (
					<DialogContent size="xl">
						<DialogHeader>
							<DialogTitle className="wrap-anywhere">
								{opened.filename}
							</DialogTitle>
						</DialogHeader>
						<TaskFilePreview
							key={opened.fileId}
							itemId={itemId}
							fileId={opened.fileId}
							onRemoved={() => setOpened(null)}
						/>
					</DialogContent>
				) : null}
			</Dialog>
		</>
	);
}

const taskFileQuery = (itemId: string, fileId: string) => ({
	...osQuery.workItems.getTaskFile.queryOptions({
		input: { workItemId: itemId, fileId },
	}),
	staleTime: FILE_LINK_FRESH_MS,
	retry: false,
});

function TaskFileTile({
	itemId,
	file,
	onOpen,
}: {
	itemId: string;
	file: TaskFile;
	onOpen: () => void;
}) {
	const image = IMAGE_MIME_TYPES.includes(file.mimeType);
	const link = useQuery({
		...taskFileQuery(itemId, file.fileId),
		enabled: image,
	});
	return (
		<Button
			type="button"
			variant={image && link.data ? "ghost" : "outline"}
			multiline
			className={
				image && link.data
					? "h-auto max-w-full p-0"
					: "max-w-full pointer-coarse:min-h-11"
			}
			aria-label={germanCopy(
				`Open ${file.filename}`,
				`${file.filename} öffnen`,
			)}
			onClick={onOpen}
		>
			{image && link.data ? (
				<ChatPreviewImage
					title={file.filename}
					size="message"
					fileUrl={link.data.url}
					refresh={() => void link.refetch({ cancelRefetch: false })}
					className="block max-h-40 max-w-full rounded-lg object-contain"
				/>
			) : (
				<span className="flex min-w-0 items-center gap-2">
					<Paperclip aria-hidden size={16} className="shrink-0" />
					<span className="min-w-0 wrap-anywhere">{file.filename}</span>
					<Text as="span" role="caption" tone="secondary" className="shrink-0">
						{link.isError
							? germanCopy("Unavailable", "Nicht verfügbar")
							: formatBytes(file.size)}
					</Text>
				</span>
			)}
		</Button>
	);
}

function TaskFilePreview({
	itemId,
	fileId,
	onRemoved,
}: {
	itemId: string;
	fileId: string;
	onRemoved: () => void;
}) {
	const client = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const query = useQuery(taskFileQuery(itemId, fileId));
	const remove = useMutation({
		mutationFn: () =>
			osApi.workItems.removeTaskFile({ workItemId: itemId, fileId }),
		onSuccess: () => {
			onRemoved();
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	if (query.isPending)
		return (
			<LoadingArea
				className="h-60"
				label={germanCopy("Loading file", "Datei wird geladen")}
			/>
		);
	if (query.isError)
		return (
			<LoadError
				title={germanCopy(
					"This file could not be loaded",
					"Diese Datei konnte nicht geladen werden",
				)}
				help={germanCopy(
					"It may have been deleted, or you may no longer have access to the task.",
					"Sie wurde möglicherweise gelöscht, oder du hast keinen Zugriff mehr auf die Aufgabe.",
				)}
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	return (
		<div className="grid min-w-0 gap-3">
			<FilePreviewContent
				workspaceId={itemId}
				resourceId={fileId}
				file={query.data}
				allowEditableCopy={false}
				onUse={() => {
					if (query.isStale && !query.isFetching) void query.refetch();
				}}
			/>
			{query.data.canRemove ? (
				<div className="flex flex-wrap items-center gap-2">
					{confirming ? (
						<>
							<Button
								type="button"
								size="sm"
								variant="destructive"
								loading={remove.isPending}
								onClick={() => remove.mutate()}
							>
								{germanCopy("Delete for everyone", "Für alle löschen")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								disabled={remove.isPending}
								onClick={() => setConfirming(false)}
							>
								{germanCopy("Keep", "Behalten")}
							</Button>
						</>
					) : (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => setConfirming(true)}
						>
							{germanCopy("Delete file", "Datei löschen")}
						</Button>
					)}
					{remove.isError ? (
						<Text role="label" tone="error" aria-live="polite">
							{errorMessage(remove.error)}
						</Text>
					) : null}
				</div>
			) : null}
		</div>
	);
}
