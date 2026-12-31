import { getChatDraftItem, setChatDraftItem } from "./chat-draft-storage";
import { takeWaitingText } from "./workspace-chat-waiting";

/**
 * The unsent message of a workspace chat, kept per conversation for this
 * window so it survives a reload, a switch to another conversation and, in
 * the Mac app, a quit or an update.
 * `null` is the new conversation, before its first message.
 */
function draftKey(workspaceId: string, conversationId: string | null) {
	return `tedix.workspace-chat.draft.${workspaceId}.${conversationId ?? "new"}`;
}

export function readWorkspaceChatDraft(
	workspaceId: string,
	conversationId: string | null,
): string {
	try {
		const key = draftKey(workspaceId, conversationId);
		const waiting = takeWaitingText(workspaceId, conversationId);
		const draft = getChatDraftItem(key) ?? "";
		if (!waiting) return draft;
		const text = [waiting, draft].filter(Boolean).join("\n\n");
		setChatDraftItem(key, text);
		return text;
	} catch {
		return "";
	}
}

export function writeWorkspaceChatDraft(
	workspaceId: string,
	conversationId: string | null,
	text: string,
) {
	try {
		setChatDraftItem(draftKey(workspaceId, conversationId), text);
	} catch {
		// Storage can be unavailable; the draft still lives on this page.
	}
}
