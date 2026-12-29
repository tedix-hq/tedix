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
		const notices = [
			overflow,
			files.length !== picked.length ? imageRefusal : null,
		].filter(Boolean);
		setAttachmentError(notices.join(" ") || null);
		if (files.length === 0) return;
		attachmentPreparationRef.current = true;
		setPreparingAttachments(true);
		const generation = ++attachmentPickGeneration.current;
		void Promise.allSettled(files.map(readComposerAttachment))
			.then((results) => {
				if (attachmentPickGeneration.current !== generation) return;
				const ready = results.flatMap((result, index) => {
					if (result.status === "fulfilled") return [result.value];
					notices.push(
						`${files[index]!.name}: ${result.reason instanceof Error ? result.reason.message : "Could not prepare attachment."}`,
					);
					return [];
				});
				setAttachments((current) => [...current, ...ready]);
				setAttachmentError(notices.join(" ") || null);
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
	const removeAttachment = (id: string) => {
		setAttachmentError(null);
		setAttachments((items) => items.filter((item) => item.id !== id));
	};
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
