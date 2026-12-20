export type ChatContext = {
	kind: "workspace" | "gadget" | "output";
	id: string;
	label: string;
};

const CONTEXT_PREFIX = "[[tedix-context:";

/** A readable durable envelope rather than browser-only composer state. */
export function encodeChatContext(
	context: ChatContext,
	content: string,
): string {
	return `${CONTEXT_PREFIX}${context.kind}:${context.id}:${encodeURIComponent(context.label)}]]\n\n${content}`;
}

export function decodeChatContext(content: string): {
	context: ChatContext | null;
	content: string;
} {
	if (!content.startsWith(CONTEXT_PREFIX)) return { context: null, content };
	const end = content.indexOf("]]\n\n");
	if (end < 0) return { context: null, content };
	const fields = content.slice(CONTEXT_PREFIX.length, end).split(":");
	if (fields.length !== 3) return { context: null, content };
	const [kind, id, encodedLabel] = fields;
	if (
		(kind !== "workspace" && kind !== "gadget" && kind !== "output") ||
		!id ||
		!encodedLabel
	) {
		return { context: null, content };
	}
	try {
		return {
			context: { kind, id, label: decodeURIComponent(encodedLabel) },
			content: content.slice(end + 4),
		};
	} catch {
		return { context: null, content };
	}
}

/** localStorage key for the per-conversation composer draft. A not-yet-created
 * conversation (`conversationId === null`) drafts under the shared "new" key. */
export function chatDraftKey(conversationId: string | null): string {
	return `tedix-os:chat-draft:${conversationId ?? "new"}`;
}

/**
 * The OS creates a conversation with its first persisted turn. An omitted id
 * is deliberately meaningful to the API (it selects the caller's default
 * Home thread), so the synthetic New state must mint an explicit id instead.
 */
export function newHomeConversationId(
	randomUuid: () => string = () => crypto.randomUUID(),
): string {
	return `home:os:${randomUuid()}`;
}

/**
 * Preserve existing and preallocated New-thread ids across retries.
 */
export function conversationIdForSend(
	conversationId: string | null,
	pendingNewConversationId: string | null,
	randomUuid: () => string = () => crypto.randomUUID(),
): string {
	return (
		conversationId ??
		pendingNewConversationId ??
		newHomeConversationId(randomUuid)
	);
}

/** Pure draft restore — storage failures (private mode, quota) read as "". */
export function restoreChatDraft(
	storage: Pick<Storage, "getItem">,
	conversationId: string | null,
): string {
	try {
		return storage.getItem(chatDraftKey(conversationId)) ?? "";
	} catch {
		return "";
	}
}
