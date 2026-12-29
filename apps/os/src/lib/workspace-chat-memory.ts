import {
	initialWorkspaceChatState,
	type WorkspaceChatState,
} from "./workspace-chat-state";

/** Chats this tab keeps after the person leaves them, newest last. */
const KEPT_CHATS = 10;

const chats = new Map<string, WorkspaceChatState>();

const keyOf = (workspaceId: string, conversationId: string) =>
	JSON.stringify([workspaceId, conversationId]);

/**
 * Remember a chat the person leaves, so coming back shows it at once. Only its
 * own messages stay; what belongs to the visit or the workspace is read again.
 */
export function keepChat(workspaceId: string, state: WorkspaceChatState): void {
	const { conversationId, turns, cursor } = state;
	if (!conversationId || !turns.length || cursor === null) return;
	if (state.pendingSend || state.lastError?.code === "conversation_deleted")
		return;
	const key = keyOf(workspaceId, conversationId);
	chats.delete(key);
	chats.set(key, {
		...initialWorkspaceChatState(conversationId),
		cursor,
		turns,
		lastEventAt: state.lastEventAt,
		conversationModelId: state.conversationModelId,
		approvalMode: state.approvalMode,
		goal: state.goal,
		goalSeq: state.goalSeq,
		hasEarlier: state.hasEarlier,
		queued: state.queued,
		removedQueued: state.removedQueued,
		returned: state.returned,
		seen: state.seen,
		approvalDecisions: state.approvalDecisions,
		approvalExecutions: state.approvalExecutions,
		models: state.models,
		viewerId: state.viewerId,
	});
	for (const oldest of chats.keys()) {
		if (chats.size <= KEPT_CHATS) break;
		chats.delete(oldest);
	}
}

/** Hands the chat over: the caller goes on folding events into it. */
export function takeKeptChat(
	workspaceId: string,
	conversationId: string | null,
): WorkspaceChatState | null {
	if (!conversationId) return null;
	const key = keyOf(workspaceId, conversationId);
	const state = chats.get(key) ?? null;
	chats.delete(key);
	return state;
}
