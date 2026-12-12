import { useRef, useState, type DragEvent, type ChangeEvent } from "react";
import {
	type ComposerAttachment,
	attachmentType,
	readComposerAttachment,
} from "@/components/chat-attachments";

export function useChatAttachments(imageRefusal: string | null) {
	const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
	const [preparingAttachments, setPreparingAttachments] = useState(false);
	const attachmentPickGeneration = useRef(0);
	const attachmentPreparationRef = useRef(false);
	const attachmentDragDepth = useRef(0);
	const [attachmentDragActive, setAttachmentDragActive] = useState(false);
	// Why the last pick refused an image, if it did. Cleared by the next pick,
	// by a model change, and on conversation switch.
	const [attachmentError, setAttachmentError] = useState<string | null>(null);
	const attachmentInputRef = useRef<HTMLInputElement | null>(null);
	// An image already attached when the operator switches to a model that
	// refuses it: the pick-time filter cannot have caught this one, so the send
	// is blocked with the same named reason rather than wedging the turn.
	const blockedByAttachedImage =
		imageRefusal !== null &&
		attachments.some((attachment) => attachment.type === "image");
	const composerAttachmentError = blockedByAttachedImage
		? imageRefusal
		: attachmentError;
	const resetAttachmentDrag = () => {
		attachmentDragDepth.current = 0;
		setAttachmentDragActive(false);
	};
	const addComposerFiles = (selected: File[]) => {
		// Ref fence also covers a picker and drop arriving before React rerenders.
		if (attachmentPreparationRef.current || selected.length === 0) return;
		const capacity = Math.max(0, 5 - attachments.length);
		if (capacity === 0) {
			setAttachmentError("Messages are limited to 5 attachments.");
			return;
		}
		const picked = selected.slice(0, capacity);
		const files =
			imageRefusal === null
				? picked
				: picked.filter((file) => attachmentType(file) !== "image");
		setAttachmentError(
			files.length !== picked.length
				? imageRefusal
				: selected.length > capacity
					? "Messages are limited to 5 attachments; extra files were not added."
					: null,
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
		attachmentDragDepth.current = 0;
		setAttachmentDragActive(false);
		setAttachments([]);
		setPreparingAttachments(false);
	};
	const onDragEnter = (event: DragEvent<HTMLFormElement>) => {
		if (!Array.from(event.dataTransfer.types).includes("Files")) return;
		event.preventDefault();
		attachmentDragDepth.current += 1;
		setAttachmentDragActive(true);
	};
	const onDragOver = (event: DragEvent<HTMLFormElement>) => {
		if (!Array.from(event.dataTransfer.types).includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect =
			preparingAttachments || attachments.length >= 5 ? "none" : "copy";
		setAttachmentDragActive(true);
	};
	const onDragLeave = () => {
		attachmentDragDepth.current = Math.max(0, attachmentDragDepth.current - 1);
		if (attachmentDragDepth.current === 0) setAttachmentDragActive(false);
	};
	const onDragEnd = resetAttachmentDrag;
	const onDrop = (event: DragEvent<HTMLFormElement>) => {
		if (!Array.from(event.dataTransfer.types).includes("Files")) return;
		event.preventDefault();
		event.stopPropagation();
		resetAttachmentDrag();
		addComposerFiles(Array.from(event.dataTransfer.files));
	};
	const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
		addComposerFiles(Array.from(event.target.files ?? []));
		event.target.value = "";
	};
	return {
		attachments,
		setAttachments,
		preparingAttachments,
		attachmentDragActive,
		attachmentInputRef,
		setAttachmentError,
		blockedByAttachedImage,
		composerAttachmentError,
		resetAttachments,
		onDragEnter,
		onDragOver,
		onDragLeave,
		onDragEnd,
		onDrop,
		onPickFiles,
	};
}
