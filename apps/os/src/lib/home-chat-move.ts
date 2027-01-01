/**
 * Copies a chat from the older Home into the person's private chats, so it
 * opens in the current chat screen. The older copy stays where it is.
 */
import type {
	HomeConversation,
	HomeMessage,
} from "@tedix/api-contract/schemas/kernel-conversations";
import { homeChatSections } from "@tedix/api-contract/utils/home-chat-import";
import { osApi } from "./api";
import {
	type ChatImportAddress,
	type ChatImportPreview,
	chatImportPages,
	missingImportFiles,
	previewChatImport,
	saveChatImport,
} from "./chat-import-save";
import { uploadWorkspaceChatFile } from "./workspace-file-upload";

const PAGE = 200;

/** Every message of the chat, oldest first, however far back it goes. */
export async function readHomeChat(
	conversationId: string,
): Promise<HomeMessage[]> {
	const byId = new Map<string, HomeMessage>();
	let cursor: string | undefined;
	do {
		const page = await osApi.kernelRuntime.readMessages({
			conversationId,
			limit: PAGE,
			...(cursor ? { cursor } : {}),
		});
		for (const message of page.messages) byId.set(message.id, message);
		// A cursor that comes back unchanged would never end.
		cursor =
			page.nextCursor && page.nextCursor !== cursor
				? page.nextCursor
				: undefined;
	} while (cursor);
	return [...byId.values()].sort((a, b) =>
		a.createdAt.localeCompare(b.createdAt),
	);
}

/**
 * Saves the chat in the person's private workspace and says where it is. A
 * chat that was copied before is found again; only newer messages are added.
 */
export function moveHomeChat(
	conversation: HomeConversation,
): Promise<ChatImportAddress> {
	// Two copies at once would each refuse the other's chat.
	const running = inFlight.get(conversation.id);
	if (running) return running;
	const copy = copyHomeChat(conversation).finally(() =>
		inFlight.delete(conversation.id),
	);
	inFlight.set(conversation.id, copy);
	return copy;
}

const inFlight = new Map<string, Promise<ChatImportAddress>>();

/**
 * Uploads the contents of every file the copy still lacks. A file that is no
 * longer stored, or larger than a chat takes, stays named in the chat.
 */
async function copyFiles(
	conversationId: string,
	messages: readonly HomeMessage[],
	preview: ChatImportPreview,
) {
	const chosen = new Map<string, File>();
	const uploads = new Map<File, string>();
	const { workspaceId } = preview;
	if (!workspaceId) return { chosen, uploads };
	const byId = new Map(messages.map((message) => [message.id, message]));
	for (const { key, messageKey, file } of missingImportFiles(preview)) {
		const message = byId.get(messageKey);
		const index = Number(file.id);
		const sent = message?.attachments?.[index];
		if (!message || !sent) continue;
		const attachment = sent.content.startsWith("data:")
			? sent
			: (
					await osApi.kernelRuntime.readAttachment({
						conversationId,
						messageId: message.id,
						sentAt: message.createdAt,
						index,
					})
				).attachment;
		if (!attachment) continue;
		// Decoded here: the page's security policy need not allow a data address.
		const binary = atob(
			attachment.content.slice(attachment.content.indexOf(",") + 1),
		);
		const picked = new File(
			[Uint8Array.from(binary, (char) => char.charCodeAt(0))],
			file.name,
			{ type: attachment.mimeType },
		);
		const { resourceId } = await uploadWorkspaceChatFile(
			workspaceId,
			picked,
			undefined,
			{ failWhenOffline: true },
		);
		chosen.set(key, picked);
		uploads.set(picked, resourceId);
	}
	return { chosen, uploads };
}

async function copyHomeChat(
	conversation: HomeConversation,
): Promise<ChatImportAddress> {
	const messages = await readHomeChat(conversation.id);
	const preview = await previewChatImport(
		homeChatSections(conversation, messages),
		true,
	);
	const { chosen, uploads } = await copyFiles(
		conversation.id,
		messages,
		preview,
	);
	if (
		preview.kind === "update" &&
		!chatImportPages(preview).length &&
		!chosen.size
	)
		return {
			workspaceId: preview.workspaceId,
			conversationId: preview.plan.last.conversationId,
		};
	// A copy that no longer matches is kept; the chat is saved beside it.
	return saveChatImport(preview, chosen, uploads);
}
