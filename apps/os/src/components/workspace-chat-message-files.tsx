import { WorkspaceFileSourceStatus } from "@/components/workspace-file-source-status";
import { workspaceFileTextFormat } from "@tedix/api-contract/utils/workspace-file-text";
import { ChatFileIcon } from "./output-workshop";
import type {
	WorkspaceChatAttachment,
	WorkspaceChatFileLocation,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import type { PendingChatFile as PendingFile } from "@/lib/workspace-chat-state";
import { ChatFileDisclosure } from "@/components/chat-file-disclosure";
import { ChatImagePreview } from "@/components/chat-image-preview";
import { Button } from "@/components/kumo/button";
import { CitedOutput } from "@/components/cited-output";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	IMAGE_MIME_TYPES,
	WorkspaceFilePreview,
} from "@/components/workspace-file-preview";
import { refreshWorkspaceFileLists } from "@/components/workspace-file-upload";
import { WhenSeen } from "./when-seen";
import { sheetSourceHref } from "@/lib/sheet-source-link";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

export function WorkspaceChatMessageFiles({
	workspaceId,
	files,
	chat,
	canSave,
}: {
	workspaceId: string;
	files?: WorkspaceChatAttachment[];
	chat?: WorkspaceChatFileLocation;
	canSave: boolean;
}) {
	const [opened, setOpened] = useState<string | null>(null);
	const current = files?.find((file) => file.outputId === opened);
	const previewable = current
		? (files?.filter((file) => !file.chatOnly || chat) ?? [])
		: [];
	const imageQueries = useQueries({
		queries: previewable.map(({ outputId: resourceId, chatOnly }) =>
			chatOnly && chat
				? osQuery.osWorkspaces.resources.getFile.queryOptions({
						input: { workspaceId, resourceId, chat },
						select: (file) => IMAGE_MIME_TYPES.includes(file.mimeType),
						staleTime: Infinity,
						retry: false,
					})
				: osQuery.osWorkspaces.resources.get.queryOptions({
						input: { workspaceId, resourceId },
						select: ({ resource }) =>
							resource.resourceType === "file" &&
							typeof resource.metadata.mimeType === "string" &&
							IMAGE_MIME_TYPES.includes(resource.metadata.mimeType),
						staleTime: Infinity,
						retry: false,
					}),
		),
	});
	const currentImage =
		imageQueries[previewable.findIndex((file) => file === current)];
	const gallery = currentImage?.isPending
		? []
		: previewable
				.filter((_, index) => !currentImage?.data || imageQueries[index]?.data)
				.map((file) => file.outputId);
	const count = gallery.length;
	const move = (step: number) =>
		setOpened((id) => {
			const index = gallery.findIndex((fileId) => fileId === id);
			return index < 0 ? id : (gallery[(index + step + count) % count] ?? id);
		});
	const onKey = useEffectEvent((event: KeyboardEvent) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		const target = event.target as HTMLElement | null;
		if (target?.closest("input, textarea, select, video, audio")) return;
		event.preventDefault();
		move(event.key === "ArrowRight" ? 1 : -1);
	});
	useEffect(() => {
		if (count < 2) return;
		const onKeyDown = (event: KeyboardEvent) => onKey(event);
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [count]);
	if (!files?.length) return null;
	return (
		<>
			<ChatFileDisclosure count={files.length}>
				<ul
					aria-label="Message files"
					className="m-0 grid list-none justify-items-end gap-1 p-0"
				>
					{files.map((file) => {
						const shown = !file.chatOnly ? (
							<WorkspaceFile
								workspaceId={workspaceId}
								file={file}
								onOpen={() => setOpened(file.outputId)}
							/>
						) : chat ? (
							<ChatUpload
								workspaceId={workspaceId}
								file={file}
								chat={chat}
								canSave={canSave}
								onOpen={() => setOpened(file.outputId)}
							/>
						) : (
							file.title
						);
						return (
							<li key={file.outputId} className="flex flex-col items-end gap-1">
								{/* A long list reads each file as it scrolls into view. */}
								{files.length > 20 ? (
									<WhenSeen className="h-8 w-px">{shown}</WhenSeen>
								) : (
									shown
								)}
							</li>
						);
					})}
				</ul>
			</ChatFileDisclosure>
			<Dialog
				open={current !== undefined}
				onOpenChange={(next) => {
					if (!next) setOpened(null);
				}}
			>
				{current ? (
					<DialogContent size="xl">
						<DialogHeader>
							<DialogTitle>{current.title}</DialogTitle>
						</DialogHeader>
						<WorkspaceFilePreview
							key={current.outputId}
							workspaceId={workspaceId}
							resourceId={current.outputId}
							{...(current.chatOnly && chat ? { chat } : {})}
						/>
						{count > 1 ? (
							<div className="flex items-center justify-center gap-3">
								<Button
									variant="outline"
									size="sm"
									aria-label="Previous file"
									icon={<CaretLeft aria-hidden />}
									onClick={() => move(-1)}
								/>
								<Text as="span" role="caption" aria-live="polite">
									{gallery.indexOf(current.outputId) + 1} of {count}
								</Text>
								<Button
									variant="outline"
									size="sm"
									aria-label="Next file"
									icon={<CaretRight aria-hidden />}
									onClick={() => move(1)}
								/>
							</div>
						) : null}
					</DialogContent>
				) : null}
			</Dialog>
		</>
	);
}

/**
 * The files of a message that is still being sent, shown in its bubble so the
 * person sees what is going out. Pictures show a preview; any other file shows
 * its name.
 */
export function PendingChatFiles({
	workspaceId,
	files,
}: {
	workspaceId: string;
	files?: PendingFile[];
}) {
	if (!files?.length) return null;
	return (
		<ChatFileDisclosure count={files.length}>
			<ul
				aria-label="Files being sent"
				className="m-0 grid list-none justify-items-end gap-1 p-0"
				data-testid="pending-chat-files"
			>
				{files.map((file) => (
					<li key={file.outputId} className="flex flex-col items-end gap-1">
						<PendingFileItem workspaceId={workspaceId} file={file} />
					</li>
				))}
			</ul>
		</ChatFileDisclosure>
	);
}

function PendingFileItem({
	workspaceId,
	file,
}: {
	workspaceId: string;
	file: PendingFile;
}) {
	const image = Boolean(file.localFile && file.mimeType?.startsWith("image/"));
	const [url, setUrl] = useState<string | null>(null);
	useEffect(() => {
		if (!file.localFile || !image) return;
		const made = URL.createObjectURL(
			file.localFile.slice(0, file.localFile.size, file.mimeType),
		);
		setUrl(made);
		return () => URL.revokeObjectURL(made);
	}, [file.localFile, file.mimeType, image]);
	return (
		<>
			{file.chatOnly ? (
				url ? (
					<img
						src={url}
						alt={file.title}
						className="workspace-chat-image-preview"
						data-size="message"
						data-testid="chat-image-preview"
					/>
				) : null
			) : (
				<ChatImagePreview
					workspaceId={workspaceId}
					outputId={file.outputId}
					title={file.title}
				/>
			)}
			<span className="inline-flex items-center gap-1">
				<ChatFileIcon title={file.title} />
				<Text as="span" role="caption">
					{file.title}
				</Text>
			</span>
		</>
	);
}

function WorkspaceFile({
	workspaceId,
	file,
	onOpen,
}: {
	workspaceId: string;
	file: WorkspaceChatAttachment;
	onOpen: () => void;
}) {
	// Shares ChatImagePreview's cached read. An uploaded file keeps its own
	// original-file preview; a native Output opens the revision saved here.
	const resource = useQuery({
		...osQuery.osWorkspaces.resources.get.queryOptions({
			input: { workspaceId, resourceId: file.outputId },
		}),
		retry: false,
		staleTime: Infinity,
	});
	const uploaded = resource.data?.resource.resourceType === "file";
	const mimeType = resource.data?.resource.metadata.mimeType;
	const hasSourceText =
		uploaded &&
		typeof mimeType === "string" &&
		workspaceFileTextFormat(file.title, mimeType) !== undefined;
	return (
		<>
			<ChatImagePreview
				workspaceId={workspaceId}
				outputId={file.outputId}
				title={file.title}
				onOpen={onOpen}
			/>
			<div className="flex flex-wrap items-center justify-end gap-2">
				{uploaded || resource.isPending ? (
					<>
						<Link
							href={sheetSourceHref(file)}
							className="min-w-0 wrap-anywhere"
						>
							<ChatFileIcon title={file.title} />
							{file.title}
						</Link>
						<Text as="span" role="caption">
							Version {file.revision}
						</Text>
						{hasSourceText && (
							<WorkspaceFileSourceStatus
								workspaceId={workspaceId}
								outputId={file.outputId}
								revisionId={file.revisionId}
							/>
						)}
					</>
				) : (
					<>
						<CitedOutput
							outputId={file.outputId}
							revisionId={file.revisionId}
							title={file.title}
							version={`Version ${file.revision}`}
						/>
						<Link href={`/outputs/${encodeURIComponent(file.outputId)}`}>
							Open current version
						</Link>
					</>
				)}
			</div>
		</>
	);
}

function ChatUpload({
	workspaceId,
	file,
	chat,
	canSave,
	onOpen,
}: {
	workspaceId: string;
	file: WorkspaceChatAttachment;
	chat: WorkspaceChatFileLocation;
	canSave: boolean;
	onOpen: () => void;
}) {
	const client = useQueryClient();
	const input = { workspaceId, resourceId: file.outputId, chat };
	const saved = useQuery({
		...osQuery.osWorkspaces.resources.get.queryOptions({
			input: { workspaceId, resourceId: file.outputId },
		}),
		enabled: canSave,
		retry: false,
	}).data?.resource;
	const save = useMutation(
		osQuery.osWorkspaces.resources.saveChatFile.mutationOptions({
			onSuccess: () => {
				void refreshWorkspaceFileLists(client, workspaceId).catch(() => {});
			},
		}),
	);
	const savedId =
		save.data?.outputId ?? (saved?.status === "active" ? file.outputId : null);
	return (
		<>
			<ChatImagePreview
				workspaceId={workspaceId}
				outputId={file.outputId}
				chat={chat}
				title={file.title}
				onOpen={onOpen}
			/>
			<div className="flex flex-wrap items-center justify-end gap-2">
				<Button variant="ghost" size="sm" onClick={onOpen}>
					<ChatFileIcon title={file.title} />
					{file.title}
				</Button>
				{savedId ? (
					<Link href={`/outputs/${encodeURIComponent(savedId)}`}>
						Saved to workspace
					</Link>
				) : canSave ? (
					<Button
						variant="outline"
						size="sm"
						disabled={save.isPending}
						onClick={() => save.mutate(input)}
					>
						{save.isPending ? "Saving…" : "Save to workspace"}
					</Button>
				) : null}
			</div>
			{save.isError ? (
				<Text as="p" role="caption" tone="error" aria-live="polite">
					{errorMessage(save.error, "Could not save the file.")}
				</Text>
			) : null}
		</>
	);
}
