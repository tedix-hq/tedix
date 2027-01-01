/**
 * Copies a chat from the older Home into the person's private chats, so it
 * opens in the current chat screen. The older copy stays where it is.
 */
import { homeChatSections } from "@tedix/api-contract/utils/home-chat-import";
import type {
	HomeConversation,
	HomeMessage,
} from "@tedix/api-contract/schemas/kernel-conversations";
import { osApi } from "./api";
import {
	type ChatImportAddress,
	previewChatImport,
	saveChatImport,
	saveChosenConversation,
} from "./chat-import-save";

const PAGE = 200;

/** Every message of the chat, oldest first, however far back it goes. */
async function readHomeChat(conversationId: string): Promise<HomeMessage[]> {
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

async function copyHomeChat(
	conversation: HomeConversation,
): Promise<ChatImportAddress> {
	const sections = homeChatSections(
		conversation,
		await readHomeChat(conversation.id),
	);
	const preview = await previewChatImport(sections, true);
	// A copy that no longer matches is kept; the chat is saved beside it.
	if (preview.kind === "new" && preview.separate)
		return saveChatImport(preview, new Map(), new Map());
	return (await saveChosenConversation(preview)).address;
}
