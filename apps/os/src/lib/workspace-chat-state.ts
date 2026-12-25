import type { ConversationSummary } from "./workspace-chat-protocol";
import type { WorkspaceChatState } from "./workspace-chat-state-types";

export type {
	ApprovalNotice,
	ApprovalRun,
	ChatApproval,
	ChatConnectionRequest,
	ChatMoveProposal,
	ChatQueuedMessage,
	ChatStep,
	ChatTediApproval,
	ChatToolImage,
	ChatTurn,
	ChatView,
	PendingChatFile,
	WaitingApproval,
	WorkspaceChatState,
} from "./workspace-chat-state-types";

export function initialWorkspaceChatState(
	conversationId: string | null,
): WorkspaceChatState {
	return {
		cursor: null,
		lastEventAt: null,
		conversationId,
		turns: [],
		waiting: [],
		approvalRun: null,
		approvalNotice: null,
		conversations: [],
		conversationsLoaded: false,
		models: [],
		conversationModelId: null,
		approvalMode: null,
		commandRules: [],
		viewerId: null,
		hasEarlier: false,
		queued: [],
		removedQueued: new Set(),
		returned: [],
		pendingSend: null,
		lastError: null,
		seen: new Set(),
		approvalDecisions: {},
		approvalExecutions: {},
		usage: null,
		usageCursor: null,
	};
}

/** The object has a message sent from this tab: as a turn, queued, read or handed back. */
export function messageAccepted(
	state: Pick<
		WorkspaceChatState,
		"turns" | "queued" | "removedQueued" | "returned"
	>,
	messageId: string,
): boolean {
	return (
		state.removedQueued.has(messageId) ||
		state.queued.some((message) => message.messageId === messageId) ||
		state.returned.some((message) => message.messageId === messageId) ||
		state.turns.some(
			(turn) =>
				turn.turnId === messageId ||
				turn.added?.some((message) => message.messageId === messageId) === true,
		)
	);
}

export function markPendingSend(
	state: WorkspaceChatState,
	send: NonNullable<WorkspaceChatState["pendingSend"]>,
): WorkspaceChatState {
	return { ...state, pendingSend: send, lastError: null };
}

export function markSendFailed(
	state: WorkspaceChatState,
	error: { code: string; message: string; clientTurnId?: string },
): WorkspaceChatState {
	return { ...state, pendingSend: null, lastError: error };
}

export function setConversations(
	state: WorkspaceChatState,
	conversations: ConversationSummary[],
): WorkspaceChatState {
	return { ...state, conversations, conversationsLoaded: true };
}

/**
 * A conversation was deleted. A chat that had it open keeps nothing of it and
 * says so; `conversation_deleted` tells the pane to go back to the list.
 */
export function removeConversation(
	state: WorkspaceChatState,
	conversationId: string,
): WorkspaceChatState {
	const conversations = state.conversations.filter(
		(row) => row.id !== conversationId,
	);
	// Its requests went with it.
	const waiting = state.waiting.filter(
		(item) => item.conversationId !== conversationId,
	);
	if (state.conversationId !== conversationId)
		return { ...state, conversations, waiting };
	return {
		...state,
		conversations,
		waiting,
		turns: [],
		hasEarlier: false,
		pendingSend: null,
		lastError: {
			code: "conversation_deleted",
			message: "This conversation was deleted.",
		},
	};
}

export function setHasEarlier(
	state: WorkspaceChatState,
	hasEarlier: boolean,
): WorkspaceChatState {
	if (state.hasEarlier === hasEarlier) return state;
	return { ...state, hasEarlier };
}
