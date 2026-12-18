import { File, Paperclip, X } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import type { useChatAttachments } from "./use-chat-attachments";

type AttachmentDraft = ReturnType<typeof useChatAttachments>;

export function ChatComposerAttachmentInput({
	attachmentDraft,
}: {
	attachmentDraft: AttachmentDraft;
}) {
	const {
		attachments,
		attachmentDragActive,
		attachmentInputRef,
		composerAttachmentError,
		onPickFiles,
		preparingAttachments,
	} = attachmentDraft;

	return (
		<>
			{attachmentDragActive ? (
				<Surface
					data-slot="attachment-dropzone"
					role="status"
					className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-2xl border-2 border-dashed border-kumo-brand p-4"
				>
					<Text role="body" className="m-0 flex items-center gap-2">
						<Paperclip size={20} aria-hidden="true" />
						{preparingAttachments
							? "Preparing attachments…"
							: attachments.length >= 5
								? "Messages are limited to 5 attachments"
								: "Drop files to attach"}
					</Text>
				</Surface>
			) : null}
			<input
				ref={attachmentInputRef}
				type="file"
				className="hidden"
				aria-label="Attach files"
				disabled={preparingAttachments}
				multiple
				onChange={onPickFiles}
			/>
			{composerAttachmentError ? (
				<p
					data-slot="attachment-error"
					role="alert"
					className="m-0 px-4 pt-3 text-kumo-danger type-tedix-caption"
				>
					{composerAttachmentError}
				</p>
			) : null}
		</>
	);
}

export function ChatComposerAttachmentPreviews({
	attachments,
	setAttachments,
}: Pick<AttachmentDraft, "attachments" | "setAttachments">) {
	if (attachments.length === 0) return null;

	return (
		<div className="flex flex-wrap gap-2 px-3 pt-3">
			{attachments.map((attachment) => (
				<div
					key={`${attachment.fileName}:${attachment.size}`}
					className="relative flex items-center gap-2 rounded-lg border border-kumo-line bg-kumo-tint px-2 py-1"
				>
					{attachment.previewUrl ? (
						<img
							src={attachment.previewUrl}
							alt=""
							className="size-8 rounded object-cover"
						/>
					) : (
						<File size={14} />
					)}
					<Text as="span" role="label" className="max-w-36 truncate">
						{attachment.fileName}
					</Text>
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						aria-label={`Remove ${attachment.fileName}`}
						onClick={() =>
							setAttachments((items) =>
								items.filter((item) => item !== attachment),
							)
						}
						icon={<X size={12} />}
					/>
				</div>
			))}
		</div>
	);
}
