import { useState } from "react";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import { getChatDraftItem, setChatDraftItem } from "@/lib/chat-draft-storage";
import type { ChatQueuedMessage } from "@/lib/workspace-chat-state";
import {
	CHAT_FILE_LIMIT,
	useWorkspaceChatFileDrop,
	useWorkspaceChatUploads,
	type WorkspaceChatComposerFile,
} from "./workspace-chat-attach";

// Draft storage holds the attachment references, with local preview files
// retained in memory for the lifetime of the page.
const attachmentDrafts = new Map<string, WorkspaceChatComposerFile[]>();

export function readDraftAttachments(key: string): WorkspaceChatComposerFile[] {
	const cached = attachmentDrafts.get(key) ?? [];
	try {
		const stored = getChatDraftItem(key);
		if (!stored) return [];
		const files = JSON.parse(stored) as WorkspaceChatComposerFile[];
		if (!Array.isArray(files)) return [];
		return files.map(
			(file) => cached.find((item) => item.outputId === file.outputId) ?? file,
		);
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
	try {
		setChatDraftItem(
			key,
			files.length
				? JSON.stringify(
						files.map(({ outputId, title, mimeType, chatOnly }) => ({
							outputId,
							title,
							mimeType,
							chatOnly,
						})),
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

export function mergeComposerFiles(files: WorkspaceChatComposerFile[]) {
	const byId = new Map<string, WorkspaceChatComposerFile>();
	for (const file of files) byId.set(file.outputId, file);
	return [...byId.values()].slice(0, CHAT_FILE_LIMIT);
}

export function mergeReturnedAttachments(
	files: WorkspaceChatComposerFile[],
	messages: readonly ChatQueuedMessage[],
) {
	return mergeComposerFiles([
		...files,
		...messages
			.flatMap((message) => message.attachments ?? [])
			.filter((file) => !files.some((item) => item.outputId === file.outputId))
			.map(({ outputId, title, chatOnly }) => ({
				outputId,
				title,
				...(chatOnly ? { chatOnly } : {}),
			})),
	]);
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
		attachedCount: selected.length,
		onAttached: (file) =>
			setSelected((files) =>
				files.some((item) => item.outputId === file.outputId) ||
				files.length >= CHAT_FILE_LIMIT
					? files
					: [...files, file],
			),
	});
	useWorkspaceChatFileDrop(
		disabledReason === null
			? { onFiles: uploads.addFiles, full: uploads.full }
			: null,
	);
	return { attachmentKey, selected, setSelected, setSelectedFiles, uploads };
}
