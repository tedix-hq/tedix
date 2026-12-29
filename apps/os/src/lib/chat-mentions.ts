/**
 * Chats, projects and models picked with `@` in an unsent message. The box
 * shows `@Title`; the sent message also says which one it is, so the agent can
 * read the chat or project, or use that exact model.
 */
import { formatChatReference } from "@tedix/api-contract/utils/chat-reference";

export interface MentionedChat {
	workspaceId: string;
	conversationId: string;
}

export type ChatMention =
	| MentionedChat
	| { projectId: string }
	| { modelId: string };

export type ChatMentions = Record<string, ChatMention>;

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

const mentionId = (mention: ChatMention) =>
	"conversationId" in mention
		? mention.conversationId
		: "projectId" in mention
			? mention.projectId
			: mention.modelId;

/** Remembers a pick and returns the name to write after `@`. */
export function addChatMention(
	draftKey: string,
	title: string,
	target: ChatMention,
): string {
	const base =
		title
			.replace(/[[\]\\`<>*_@\s]+/g, " ")
			.trim()
			.slice(0, 60) || "Untitled";
	const mentions = readChatMentions(draftKey);
	let label = base;
	for (
		let n = 2;
		mentions[label] && mentionId(mentions[label]!) !== mentionId(target);
		n++
	)
		label = `${base} ${n}`;
	const next = { ...mentions, [label]: target };
	unsaved.set(draftKey, next);
	try {
		localStorage.setItem(KEY + draftKey, JSON.stringify(next));
	} catch {}
	return label;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text to send: each picked `@Title` gains its link or its id. */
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
		const mention = mentions[label]!;
		if ("projectId" in mention)
			return `[@${label}](/work/projects/${mention.projectId})`;
		if ("modelId" in mention) return `@${label} (model \`${mention.modelId}\`)`;
		return formatChatReference(
			label,
			mention.workspaceId,
			mention.conversationId,
		);
	});
}
