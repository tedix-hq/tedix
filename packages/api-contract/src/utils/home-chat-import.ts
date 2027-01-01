import { chatImportSections } from "../integrations/t3-code/chat-import";
import {
	type ChatImportMessage,
	type ChatImportTranscript,
	HOME_CHAT_PROVIDER,
} from "../schemas/chat-import";
import type {
	HomeConversation,
	HomeMessage,
} from "../schemas/kernel-conversations";

/** What a person saw of one message; a reply still being written is left out. */
function shownMessage(
	message: HomeMessage,
	fromAgent: boolean,
): ChatImportMessage[] {
	const { role, status, content, attachments = [], id, runId } = message;
	if (role !== "user" && role !== "assistant") return [];
	if (status === "pending" || status === "streaming") return [];
	// A file's content stays with the older copy; the chat names it.
	const files = attachments.map(({ fileName }) => `[File: ${fileName}]`);
	const text = [content.trim(), ...files].filter(Boolean).join("\n\n");
	if (!text) return [];
	return [
		{
			role,
			text,
			...(role === "user" && fromAgent ? { sender: "agent" as const } : {}),
			source: { id: id.slice(0, 500), ...(runId ? { runId } : {}) },
		},
	];
}

/**
 * A chat from the older Home as the requests that save it in one workspace
 * chat. `messages` are in the order they were written.
 */
export function homeChatSections(
	conversation: Pick<HomeConversation, "id" | "title" | "origin">,
	messages: HomeMessage[],
): ChatImportTranscript[] {
	const fromAgent = conversation.origin === "agent";
	return chatImportSections({
		provider: HOME_CHAT_PROVIDER,
		title: conversation.title?.trim().slice(0, 80) || "Earlier chat",
		thread: { threadId: conversation.id.slice(0, 500) },
		messages: messages.flatMap((message) => shownMessage(message, fromAgent)),
	});
}
