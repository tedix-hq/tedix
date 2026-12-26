export const OPEN_CHAT_IMPORT = "tedix-open-chat-import";

/** Opens the import window of the chat page from anywhere on it. */
export function openChatImport() {
	window.dispatchEvent(new Event(OPEN_CHAT_IMPORT));
}
