import type { WorkspaceStorage } from "./runtime";
import type { WorkspaceSession } from "./session-access";

export const privateMemoryKey = (conversationId: string) =>
	`private-memory-reader:${conversationId}`;

/** A reply can repeat a lookup in later turns, so protect the whole chat. */
export function privateMemoryReader(
	store: Pick<WorkspaceStorage, "get">,
	conversationId: string,
) {
	return store.get<string>(privateMemoryKey(conversationId));
}

export function canReadPrivateMemoryChat(
	store: Pick<WorkspaceStorage, "get">,
	conversationId: string | null | undefined,
	userId?: string,
) {
	const reader = conversationId && privateMemoryReader(store, conversationId);
	return !reader || reader === userId;
}

export const PRIVATE_MEMORY_CHAT =
	"This chat is private to the person who read organization memory here.";

export function privateMemoryViewer(session: WorkspaceSession) {
	return session.actorKind === "user" && session.scopes === null
		? session.actorId
		: undefined;
}
