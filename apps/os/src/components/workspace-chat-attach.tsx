import { WorkspaceFileSourceStatus } from "@/components/workspace-file-source-status";
import { ChatFileIcon } from "./output-workshop";
import { useChatFileDrop } from "./use-chat-file-drop";
import { formatPercentPoints } from "@/lib/format";
import { WAITING_FOR_CONNECTION } from "@/lib/workspace-file-upload";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	type ComponentProps,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { Paperclip, X } from "@phosphor-icons/react";
import { officeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import {
	isTextFile,
	workspaceFileTextFormat,
} from "@tedix/api-contract/utils/workspace-file-text";
import {
	ChatImageOpen,
	ChatImagePreview,
} from "@/components/chat-image-preview";
import { ChatFileDisclosure } from "@/components/chat-file-disclosure";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	IMAGE_MIME_TYPES,
	WorkspaceFilePreview,
	WorkspaceLocalFilePreview,
} from "@/components/workspace-file-preview";
import { osQuery } from "@/lib/os-query-options";
import { registerAskBox } from "@/lib/browser-ask";
import { cn } from "@/lib/utils";
import {
	DropContext,
	type DropTarget,
	type WorkspaceChatComposerFile,
	type WorkspaceChatUpload,
} from "./workspace-chat-upload-hooks";

export {
	CHAT_FILE_LIMIT,
	useWorkspaceChatFileDrop,
	useWorkspaceChatUploads,
	type WorkspaceChatComposerFile,
	type WorkspaceChatUpload,
} from "./workspace-chat-upload-hooks";

/**
 * The workspace chat panel as a place to drop files. The composer inside it
 * says what to do with them through `useWorkspaceChatFileDrop`; while no
 * composer accepts files, a drag is left alone.
 */
export function WorkspaceChatDropZone({
	children,
	className,
	ref,
	...props
}: Omit<ComponentProps<"div">, "ref"> & {
	ref?: RefObject<HTMLDivElement | null>;
}) {
	const target = useRef<DropTarget | null>(null);
	const ownZone = useRef<HTMLDivElement>(null);
	const zone = ref ?? ownZone;
	useEffect(
		() =>
			zone.current
				? registerAskBox({
						element: zone.current,
						target: () => target.current,
					})
				: undefined,
		[],
	);
	const register = useCallback((next: DropTarget) => {
		target.current = next;
		return () => {
			if (target.current === next) target.current = null;
		};
	}, []);
	const { active, dropHandlers } = useChatFileDrop(
		() => target.current !== null,
		(files) => target.current?.onDrop(files),
	);
	return (
		<DropContext.Provider value={register}>
			<div
				{...props}
				ref={zone}
				className={cn("relative", className)}
				{...dropHandlers}
			>
				{children}
				{active ? (
					<Surface
						data-slot="attachment-dropzone"
						role="status"
						className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-2xl border-2 border-dashed border-kumo-brand p-4"
					>
						<Text role="body" className="m-0 flex items-center gap-2">
							<Paperclip size={20} aria-hidden="true" />
							{target.current?.room()
								? "Drop files or folders to attach"
								: "This message has no room for more files"}
						</Text>
					</Surface>
				) : null}
			</div>
		</DropContext.Provider>
	);
}

/** The files on the message being written, and the ones still uploading. */
export function WorkspaceChatComposerFiles({
	workspaceId,
	files,
	uploads,
	notice,
	onRemove,
	onRemoveUpload,
}: {
	workspaceId: string;
	files: WorkspaceChatComposerFile[];
	uploads: WorkspaceChatUpload[];
	notice: string | null;
	onRemove: (outputId: string) => void;
	onRemoveUpload: (id: number) => void;
}) {
	const [previewing, setPreviewing] =
		useState<WorkspaceChatComposerFile | null>(null);
	const [previewOpen, setPreviewOpen] = useState(false);
	return (
		<>
			{notice ? (
				<Text
					as="p"
					role="caption"
					tone="error"
					className="m-0 max-h-20 overflow-y-auto px-1 wrap-anywhere"
					data-slot="attachment-error"
					aria-live="assertive"
				>
					{notice}
				</Text>
			) : null}
			{files.length + uploads.length > 0 ? (
				<ChatFileDisclosure count={files.length + uploads.length}>
					<ul
						aria-label="Files added to this message"
						className="workspace-chat-composer-files"
					>
						{files.map((file) => (
							<AttachedFile
								key={file.outputId}
								workspaceId={workspaceId}
								file={file}
								onOpen={() => {
									setPreviewing(file);
									setPreviewOpen(true);
								}}
								onRemove={() => onRemove(file.outputId)}
							/>
						))}
						{uploads.map((upload) => (
							<li
								key={`upload-${upload.id}`}
								data-state={upload.error ? "failed" : "uploading"}
							>
								<ChatFileIcon title={upload.name} />
								{upload.error ? (
									// Under the name, so a long reason does not crush it.
									<span className="grid min-w-0 py-1">
										<span className="truncate">{upload.name}</span>
										<Text
											as="span"
											role="caption"
											tone="error"
											className="[overflow-wrap:anywhere]"
											aria-live="polite"
										>
											{upload.error}
										</Text>
									</span>
								) : (
									<>
										<span className="truncate">{upload.name}</span>
										<Text as="span" role="caption" aria-live="polite">
											{upload.waiting
												? WAITING_FOR_CONNECTION
												: upload.progress >= 100
													? "Saving file…"
													: `Uploading ${formatPercentPoints(upload.progress)}`}
										</Text>
									</>
								)}
								<WithTooltip label="Remove">
									<Button
										type="button"
										size="icon-sm"
										variant="ghost"
										aria-label={`Remove ${upload.name}`}
										onClick={() => onRemoveUpload(upload.id)}
									>
										<X aria-hidden size={12} />
									</Button>
								</WithTooltip>
							</li>
						))}
					</ul>
				</ChatFileDisclosure>
			) : null}
			<Dialog
				open={previewOpen}
				onOpenChange={setPreviewOpen}
				onOpenChangeComplete={(open) => {
					if (!open) setPreviewing(null);
				}}
			>
				{previewing && (
					<DialogContent size="xl">
						<DialogHeader>
							<DialogTitle>{previewing.title}</DialogTitle>
						</DialogHeader>
						{previewing.localFile && previewing.mimeType ? (
							<WorkspaceLocalFilePreview
								workspaceId={workspaceId}
								resourceId={previewing.outputId}
								file={previewing.localFile}
								mimeType={previewing.mimeType}
							/>
						) : (
							<WorkspaceFilePreview
								workspaceId={workspaceId}
								resourceId={previewing.outputId}
							/>
						)}
					</DialogContent>
				)}
			</Dialog>
		</>
	);
}

function AttachedFile({
	workspaceId,
	file,
	onOpen,
	onRemove,
}: {
	workspaceId: string;
	file: WorkspaceChatComposerFile;
	onOpen: () => void;
	onRemove: () => void;
}) {
	// An uploaded file's document shares its resource's id; a document, sheet
	// or deck made in the workspace has no such resource and stays a label.
	const resource = useQuery({
		...osQuery.osWorkspaces.resources.get.queryOptions({
			input: { workspaceId, resourceId: file.outputId },
		}),
		enabled: !file.chatOnly,
		retry: false,
		staleTime: Infinity,
	}).data?.resource;
	const mimeType = file.chatOnly
		? file.mimeType
		: resource?.resourceType === "file" &&
			  typeof resource.metadata.mimeType === "string"
			? resource.metadata.mimeType
			: undefined;
	const localImage =
		file.localFile && mimeType && IMAGE_MIME_TYPES.includes(mimeType)
			? file.localFile
			: null;
	const [localUrl, setLocalUrl] = useState<string | null>(null);
	useEffect(() => {
		if (!localImage || !mimeType) return;
		const url = URL.createObjectURL(
			localImage.slice(0, localImage.size, mimeType),
		);
		setLocalUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [localImage, mimeType]);
	const canPreview =
		(file.localFile || resource?.resourceType === "file") &&
		(mimeType === "application/pdf" ||
			(mimeType !== undefined && IMAGE_MIME_TYPES.includes(mimeType)) ||
			// Text that is still here shows what the message would take along.
			(file.localFile !== undefined && isTextFile(file.title, mimeType)) ||
			officeFileFormat(file.title, mimeType) !== null);
	return (
		<li data-image={localImage && localUrl ? true : undefined}>
			{file.chatOnly ? (
				localUrl && localImage ? (
					<ChatImageOpen title={file.title} onOpen={onOpen}>
						<img
							src={localUrl}
							alt={file.title}
							className="workspace-chat-image-preview"
							data-size="chip"
						/>
					</ChatImageOpen>
				) : null
			) : (
				<ChatImagePreview
					workspaceId={workspaceId}
					outputId={file.outputId}
					title={file.title}
					size="chip"
					onOpen={canPreview ? onOpen : undefined}
				/>
			)}
			{localImage && localUrl ? null : (
				<>
					<ChatFileIcon title={file.title} />
					{canPreview ? (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="min-w-0 shrink! px-1"
							aria-label={`Preview ${file.title}`}
							title="Preview"
							onClick={onOpen}
						>
							<span className="truncate">{file.title}</span>
						</Button>
					) : (
						<span className="truncate">{file.title}</span>
					)}
				</>
			)}
			{!file.chatOnly &&
				mimeType &&
				workspaceFileTextFormat(file.title, mimeType) && (
					<WorkspaceFileSourceStatus
						workspaceId={workspaceId}
						outputId={file.outputId}
					/>
				)}
			<WithTooltip label="Remove">
				<Button
					type="button"
					size="icon-sm"
					variant="ghost"
					aria-label={`Remove ${file.title}`}
					onClick={onRemove}
				>
					<X aria-hidden size={12} />
				</Button>
			</WithTooltip>
		</li>
	);
}
