import { chatCaption } from "./workspace-chat-caption";
import type {
	ConversationSummary,
	WorkspaceChatLedgerEvent,
} from "./workspace-chat-protocol";
import type { WorkspaceChatState } from "./workspace-chat-state";

export function applyConversationUpdate(
	state: WorkspaceChatState,
	event: Extract<WorkspaceChatLedgerEvent, { type: "conversation.updated" }>,
): WorkspaceChatState {
	const previous = state.conversations.find(
		(conversation) => conversation.id === event.conversationId,
	);
	if (previous && previous.updatedAt > event.at) return state;
	const archivedAt =
		event.archivedAt === undefined ? previous?.archivedAt : event.archivedAt;
	const pinnedAt =
		event.pinnedAt === undefined ? previous?.pinnedAt : event.pinnedAt;
	const conversation: ConversationSummary = {
		id: event.conversationId,
		title: event.title === undefined ? (previous?.title ?? null) : event.title,
		updatedAt: event.updatedAt ?? event.at,
		lastTurnAt: previous?.lastTurnAt ?? event.lastTurnAt ?? null,
		...(event.updatedAt !== undefined && (previous?.olderThanPage ?? !previous)
			? { olderThanPage: true }
			: {}),
		...(previous?.running ? { running: true } : {}),
		...(previous?.pendingApprovals
			? { pendingApprovals: previous.pendingApprovals }
			: {}),
		...(archivedAt ? { archivedAt } : {}),
		...(pinnedAt ? { pinnedAt } : {}),
		sideChatParentId: event.sideChatParentId ?? previous?.sideChatParentId,
		...(event.withoutMemory || previous?.withoutMemory
			? { withoutMemory: true }
			: {}),
		...(event.importedSideChat || previous?.importedSideChat
			? { importedSideChat: true }
			: {}),
		...(previous?.startedBy ? { startedBy: previous.startedBy } : {}),
		...(previous?.usage ? { usage: previous.usage } : {}),
		tediId:
			event.tediId === undefined ? (previous?.tediId ?? null) : event.tediId,
	};
	return {
		...state,
		cursor: Math.max(state.cursor ?? -1, event.seq),
		conversations: [
			...state.conversations.filter((item) => item.id !== event.conversationId),
			conversation,
		].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
	};
}

export function applyTurnToConversationSummary(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (event.type === "turn.started") {
		const previous = state.conversations.find(
			(row) => row.id === event.conversationId,
		);
		const conversation: ConversationSummary = {
			id: event.conversationId,
			title:
				previous?.title ??
				(chatCaption(event) || event.attachments?.[0]?.title || "")
					.replace(/\s+/g, " ")
					.slice(0, 80),
			updatedAt:
				previous && previous.updatedAt > event.at
					? previous.updatedAt
					: event.at,
			lastTurnAt:
				previous?.lastTurnAt && previous.lastTurnAt > event.at
					? previous.lastTurnAt
					: event.at,
			// An older history page must not revive a turn that already finished.
			running:
				previous?.running === true ||
				state.cursor === null ||
				event.seq > state.cursor,
			...(previous?.pendingApprovals
				? { pendingApprovals: previous.pendingApprovals }
				: {}),
			// Replaying its history leaves a chat past the newest page there.
			...(previous?.olderThanPage && previous.updatedAt >= event.at
				? { olderThanPage: true }
				: {}),
			...(previous?.archivedAt ? { archivedAt: previous.archivedAt } : {}),
			...(previous?.pinnedAt ? { pinnedAt: previous.pinnedAt } : {}),
			sideChatParentId: event.sideChatParentId ?? previous?.sideChatParentId,
			...(previous?.withoutMemory ? { withoutMemory: true } : {}),
			...(event.importedSideChat || previous?.importedSideChat
				? { importedSideChat: true }
				: {}),
			...(previous?.startedBy ? { startedBy: previous.startedBy } : {}),
			...(previous?.usage ? { usage: previous.usage } : {}),
			// A handoff, an automatic reply or a background task has its own
			// author or executor, but keeps the recipient the person was talking to.
			tediId:
				previous &&
				((previous.lastTurnAt && previous.lastTurnAt > event.at) ||
					event.handedFrom ||
					event.runReport ||
					event.commandReport ||
					event.backgroundTask ||
					event.fromAppId ||
					event.asked)
					? (previous.tediId ?? null)
					: event.handedFrom
						? event.handedFrom.tediId
						: (event.respondingTediId ?? null),
		};
		return {
			...state,
			conversations: [
				...state.conversations.filter((row) => row.id !== conversation.id),
				conversation,
			].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
		};
	}
	if (
		event.type === "turn.finished" ||
		(event.type === "turn.retrying" &&
			state.turns.some(
				(turn) => turn.turnId === event.turnId && turn.status === "running",
			))
	) {
		const finished = state.conversations.find(
			(row) => row.id === event.conversationId && row.running,
		);
		if (finished)
			return {
				...state,
				conversations: state.conversations.map((row) =>
					row === finished ? { ...row, running: false } : row,
				),
			};
	}
	return state;
}
