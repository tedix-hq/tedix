import { useRef, useState } from "react";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import { getChatDraftItem, setChatDraftItem } from "@/lib/chat-draft-storage";
import { useFilesDroppedOnChat } from "@/lib/chat-dropped-files";
import { holdReload } from "@/lib/background-reload";
import { uploadWorkspaceChatFile } from "@/lib/workspace-file-upload";
import type { ChatQueuedMessage } from "@/lib/workspace-chat-state";
import {
	CHAT_FILE_LIMIT,
	useWorkspaceChatFileDrop,
	useWorkspaceChatUploads,
	type WorkspaceChatComposerFile,
} from "./workspace-chat-attach";
import { attachmentLimitNotice } from "./workspace-chat-upload-hooks";

// Draft storage holds the attachment references, with local preview files
// retained in memory for the lifetime of the page.
const attachmentDrafts = new Map<string, WorkspaceChatComposerFile[]>();
holdReload(() =>
	[...attachmentDrafts.values()].flat().some((file) => file.held),
);

export function readDraftAttachments(key: string): WorkspaceChatComposerFile[] {
	const cached = attachmentDrafts.get(key) ?? [];
	// Only this page has them; storage never names them.
	const held = cached.filter((file) => file.held);
	try {
		const stored = getChatDraftItem(key);
		if (!stored) return held;
		const files = JSON.parse(stored) as WorkspaceChatComposerFile[];
		if (!Array.isArray(files)) return held;
		return [
			...files.map(
				(file) =>
					cached.find((item) => item.outputId === file.outputId) ?? file,
			),
			...held,
		];
	} catch {
		return cached;
	}
}

export function writeDraftAttachments(
	key: string,
	files: WorkspaceChatComposerFile[],
) {
	if (files.length) attachmentDrafts.set(key, files);
	else attachmentDrafts.delete(key);
	const uploaded = files.filter((file) => !file.held);
	try {
		setChatDraftItem(
			key,
			uploaded.length
				? JSON.stringify(
						uploaded.map(
							({ outputId, title, mimeType, chatOnly, ownPlanMisses }) => ({
								outputId,
								title,
								mimeType,
								chatOnly,
								ownPlanMisses,
							}),
						),
					)
				: "",
		);
	} catch {
		// The draft remains available in this page's memory.
	}
}

export function moveDraftAttachments(previousKey: string, nextKey: string) {
	const files = readDraftAttachments(previousKey);
	writeDraftAttachments(previousKey, []);
	writeDraftAttachments(nextKey, files);
}

export function draftAttachmentKey(
	workspaceId: string,
	conversationId: string | null,
) {
	return `tedix.workspace-chat.attachments.${JSON.stringify([workspaceId, conversationId])}`;
}

function uniqueComposerFiles(files: WorkspaceChatComposerFile[]) {
	const byId = new Map<string, WorkspaceChatComposerFile>();
	for (const file of files) byId.set(file.outputId, file);
	return [...byId.values()];
}

export function mergeComposerFiles(files: WorkspaceChatComposerFile[]) {
	return uniqueComposerFiles(files).slice(0, CHAT_FILE_LIMIT);
}

export function mergeReturnedAttachments(
	files: WorkspaceChatComposerFile[],
	messages: readonly Pick<ChatQueuedMessage, "attachments">[],
	room: number,
) {
	const merged = uniqueComposerFiles([
		...files,
		...messages
			.flatMap((message) => message.attachments ?? [])
			.filter((file) => !files.some((item) => item.outputId === file.outputId))
			.map(({ outputId, title, chatOnly, ownPlanMisses }) => ({
				outputId,
				title,
				...(ownPlanMisses ? { ownPlanMisses } : {}),
				...(chatOnly ? { chatOnly } : {}),
			})),
	]);
	const capacity = files.length + room;
	return {
		files: merged.slice(0, capacity),
		notice: attachmentLimitNotice(
			merged.slice(capacity).map(({ title }) => title),
		),
	};
}

export function toChatAttachmentInputs(
	files: WorkspaceChatComposerFile[],
): WorkspaceChatAttachmentInput[] {
	return files.map(({ outputId, chatOnly }) => ({
		outputId,
		...(chatOnly ? { chatOnly } : {}),
	}));
}

export function useComposerAttachments(
	workspaceId: string,
	draftConversationId: string | null,
	disabledReason: string | null,
	attachmentScope = workspaceId,
) {
	const attachmentKey = draftAttachmentKey(
		attachmentScope,
		draftConversationId,
	);
	const [selected, setSelectedFiles] = useState(() =>
		readDraftAttachments(attachmentKey),
	);
	const setSelected = (
		update: (files: WorkspaceChatComposerFile[]) => WorkspaceChatComposerFile[],
	) => {
		const files = update(readDraftAttachments(attachmentKey));
		writeDraftAttachments(attachmentKey, files);
		setSelectedFiles(files);
	};
	// New uploads join files picked from the workspace in the current draft.
	const uploads = useWorkspaceChatUploads({
		workspaceId,
		attachedCount: () => readDraftAttachments(attachmentKey).length,
		onAttached: (file) =>
			setSelected((files) =>
				files.some((item) => item.outputId === file.outputId) ||
				files.length >= CHAT_FILE_LIMIT
					? files
					: [...files, file],
			),
	});
	/** Adds a file of the workspace; false when the message has no room. */
	const addFile = (file: { outputId: string; title: string }) => {
		const files = readDraftAttachments(attachmentKey);
		if (files.some((item) => item.outputId === file.outputId)) return true;
		if (files.length >= CHAT_FILE_LIMIT || uploads.room() === 0) {
			uploads.setNotice(attachmentLimitNotice([file.title]));
			return false;
		}
		uploads.setNotice(null);
		setSelected((current) => [...current, file]);
		return true;
	};
	/** Adds files that leave this device only when the message is sent. */
	const hold = (files: File[]) => {
		const capacity = uploads.room();
		uploads.setNotice(
			attachmentLimitNotice(files.slice(capacity).map((file) => file.name)),
		);
		setSelected((current) =>
			mergeComposerFiles([
				...current,
				...files.slice(0, capacity).map((file) => ({
					outputId: crypto.randomUUID(),
					title: file.name,
					chatOnly: true as const,
					localFile: file,
					mimeType: file.type,
					held: true as const,
				})),
			]),
		);
	};
	const latest = useRef({ attachmentKey, setSelected });
	latest.current = { attachmentKey, setSelected };
	const [uploadingHeld, setUploadingHeld] = useState(false);
	/** Uploads the held files; false when the message cannot go out now. */
	const uploadHeld = async () => {
		const held = selected.filter((file) => file.held);
		setUploadingHeld(true);
		const ready = new Map<string, WorkspaceChatComposerFile>();
		await Promise.allSettled(
			held.map(async ({ held: _, ...file }) => {
				const saved = await uploadWorkspaceChatFile(
					workspaceId,
					file.localFile!,
					undefined,
					{
						onWaiting: (waiting) =>
							uploads.setNotice(
								waiting
									? "Waiting for connection. Your message is sent when its files are uploaded."
									: null,
							),
					},
				);
				ready.set(file.outputId, {
					...file,
					outputId: saved.resourceId,
					title: saved.filename,
					mimeType: saved.mimeType,
					ownPlanMisses: saved.ownPlanMisses,
				});
			}),
		);
		const settle = (files: WorkspaceChatComposerFile[]) =>
			files.map((file) => ready.get(file.outputId) ?? file);
		// The person can open another chat meanwhile; the draft stays in its own.
		if (latest.current.attachmentKey !== attachmentKey)
			writeDraftAttachments(
				attachmentKey,
				settle(readDraftAttachments(attachmentKey)),
			);
		latest.current.setSelected(settle);
		setUploadingHeld(false);
		if (ready.size < held.length)
			uploads.setNotice(
				"The files from the browser tab could not be uploaded, so your message was not sent. Send it again to retry.",
			);
		const now = readDraftAttachments(latest.current.attachmentKey);
		return (
			ready.size === held.length &&
			[...ready.values()].every((file) =>
				now.some((item) => item.outputId === file.outputId),
			)
		);
	};
	const readingDrop = useWorkspaceChatFileDrop(
		disabledReason === null
			? {
					onFiles: uploads.addFiles,
					onError: uploads.setNotice,
					onAsk: hold,
					room: uploads.room,
				}
			: null,
		attachmentKey,
	);
	useFilesDroppedOnChat(
		workspaceId,
		draftConversationId,
		disabledReason === null,
		uploads.addFiles,
	);
	return {
		attachmentKey,
		selected,
		setSelected,
		setSelectedFiles,
		addFile,
		removeFile(outputId: string) {
			uploads.setNotice(null);
			setSelected((files) =>
				files.filter((item) => item.outputId !== outputId),
			);
		},
		uploads: { ...uploads, busy: uploads.busy || readingDrop },
		uploadingHeld,
		uploadHeld,
	};
}
