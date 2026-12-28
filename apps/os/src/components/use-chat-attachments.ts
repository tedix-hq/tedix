import { useRef, useState } from "react";
import { CHAT_ATTACHMENT_MAX_COUNT } from "@tedix/api-contract/schemas/chat-attachments";
import {
	type ComposerAttachment,
	attachmentType,
	readComposerAttachment,
} from "@/components/chat-attachments";
import { attachmentLimitNotice } from "./workspace-chat-upload-hooks";

export function useChatAttachments(imageRefusal: string | null) {
	const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
	const [preparingAttachments, setPreparingAttachments] = useState(false);
	const attachmentPickGeneration = useRef(0);
	const attachmentPreparationRef = useRef(false);
	// Why the last pick refused an image, if it did. Cleared by the next pick,
	// by a model change, and on conversation switch.
	const [attachmentError, setAttachmentError] = useState<string | null>(null);
	// An image already attached when the operator switches to a model that
	// refuses it: the pick-time filter cannot have caught this one, so the send
	// is blocked with the same named reason rather than wedging the turn.
	const blockedByAttachedImage =
		imageRefusal !== null &&
		attachments.some((attachment) => attachment.type === "image");
	const composerAttachmentError = blockedByAttachedImage
		? imageRefusal
		: attachmentError;
	const addFiles = (selected: File[]) => {
		// Ref fence also covers a picker and drop arriving before React rerenders.
		if (selected.length === 0) return;
		if (attachmentPreparationRef.current) {
			setAttachmentError(
				"The last files are still being added. Add these again in a moment.",
			);
			return;
		}
		const capacity = Math.max(
			0,
			CHAT_ATTACHMENT_MAX_COUNT - attachments.length,
		);
		const picked = selected.slice(0, capacity);
		const files =
			imageRefusal === null
				? picked
				: picked.filter((file) => attachmentType(file) !== "image");
		const overflow = attachmentLimitNotice(
			selected.slice(capacity).map((file) => file.name),
			CHAT_ATTACHMENT_MAX_COUNT,
		);
		setAttachmentError(
			[overflow, files.length !== picked.length ? imageRefusal : null]
				.filter(Boolean)
				.join(" ") || null,
		);
		if (files.length === 0) return;
		attachmentPreparationRef.current = true;
		setPreparingAttachments(true);
		const generation = ++attachmentPickGeneration.current;
		void Promise.all(files.map(readComposerAttachment))
			.then((items) => {
				if (attachmentPickGeneration.current === generation)
					setAttachments((current) => [...current, ...items]);
			})
			.catch((error: unknown) => {
				if (attachmentPickGeneration.current !== generation) return;
				setAttachmentError(
					error instanceof Error
						? error.message
						: "Could not prepare attachment.",
				);
			})
			.finally(() => {
				if (attachmentPickGeneration.current === generation) {
					attachmentPreparationRef.current = false;
					setPreparingAttachments(false);
				}
			});
	};
	const resetAttachments = () => {
		setAttachmentError(null);
		attachmentPickGeneration.current += 1;
		attachmentPreparationRef.current = false;
		setAttachments([]);
		setPreparingAttachments(false);
	};
	const removeAttachment = (id: string) =>
		setAttachments((items) => items.filter((item) => item.id !== id));
	return {
		attachments,
		setAttachments,
		preparingAttachments,
		setAttachmentError,
		blockedByAttachedImage,
		composerAttachmentError,
		resetAttachments,
		addFiles,
		removeAttachment,
	};
}
