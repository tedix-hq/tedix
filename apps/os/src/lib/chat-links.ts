import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "./chat-tedi-conversations";

/** A chat of this organization, named by its address. */
export type ChatAddress = { workspaceId: string; conversationId: string };

/** The chat a pasted text is the link of; `null` for any other text. */
export function pastedChatLink(
	text: string,
	origin = window.location.origin,
): ChatAddress | null {
	const link = text.trim();
	if (!link.startsWith(`${origin}/`) || /\s/.test(link)) return null;
	const url = URL.parse(link);
	const conversation = url?.searchParams.get("conversation");
	if (!url || !conversation) return null;
	if (url.pathname === "/chat")
		return parseTediChatConversationId(conversation);
	const workspaceId = /^\/workspace\/([^/]+)$/.exec(url.pathname)?.[1];
	return workspaceId
		? parseTediChatConversationId(
				tediChatConversationId(workspaceId, conversation),
			)
		: null;
}

/** Longest message a prompt link carries. */
export const PROMPT_LINK_MAX = 8_000;

/** Zero-width, direction and tag characters, which a reader cannot see. */
const HIDDEN =
	/[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;

/** The message a prompt link fills in; hidden characters are left out. */
export function promptFromLink(value: unknown): string | undefined {
	if (typeof value !== "string" && typeof value !== "number") return undefined;
	const text = String(value).replace(HIDDEN, "").trim();
	return text && text.length <= PROMPT_LINK_MAX ? text : undefined;
}

/** A link that opens a new chat with this message written but not sent. */
export function promptLink(text: string, origin = window.location.origin) {
	const url = new URL("/chat", origin);
	url.searchParams.set("prompt", text.trim());
	return url.toString();
}
