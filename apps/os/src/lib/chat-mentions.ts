/**
 * Chats picked with `@` in an unsent message. The box shows `@Title`; the
 * sent message carries the link, so the agent can read the chat.
 */
import { formatChatReference } from "@tedix/api-contract/utils/chat-reference";

export interface MentionedChat {
	workspaceId: string;
	conversationId: string;
}

export type ChatMentions = Record<string, MentionedChat>;

const KEY = "tedix-os:chat-mentions:";
const unsaved = new Map<string, ChatMentions>();

export function readChatMentions(draftKey: string): ChatMentions {
	try {
		const kept = localStorage.getItem(KEY + draftKey);
		if (kept) return JSON.parse(kept) as ChatMentions;
	} catch {}
	return unsaved.get(draftKey) ?? {};
}

export function clearChatMentions(draftKey: string) {
	unsaved.delete(draftKey);
	try {
		localStorage.removeItem(KEY + draftKey);
	} catch {}
}

/** Remembers a pick and returns the name to write after `@`. */
export function addChatMention(
	draftKey: string,
	title: string,
	chat: MentionedChat,
): string {
	const base =
		title
			.replace(/[[\]\\`<>*_@\s]+/g, " ")
			.trim()
			.slice(0, 60) || "Chat";
	const mentions = readChatMentions(draftKey);
	let label = base;
	for (
		let n = 2;
		(mentions[label]?.conversationId ?? chat.conversationId) !==
		chat.conversationId;
		n++
	)
		label = `${base} ${n}`;
	const next = { ...mentions, [label]: chat };
	unsaved.set(draftKey, next);
	try {
		localStorage.setItem(KEY + draftKey, JSON.stringify(next));
	} catch {}
	return label;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text to send: each picked `@Title` becomes its link. */
export function expandChatMentions(
	text: string,
	mentions: ChatMentions,
): string {
	// Longest first, so "@Plan" never takes the start of "@Plan 2".
	const labels = Object.keys(mentions).sort((a, b) => b.length - a.length);
	if (!labels.length) return text;
	const pattern = new RegExp(
		`(?<![\\[\\p{L}\\p{N}_])@(${labels.map(escape).join("|")})(?![\\p{L}\\p{N}_\\]])`,
		"gu",
	);
	return text.replace(pattern, (_, label: string) => {
		const chat = mentions[label]!;
		return formatChatReference(label, chat.workspaceId, chat.conversationId);
	});
}
