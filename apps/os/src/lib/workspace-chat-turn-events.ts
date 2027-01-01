import {
	applyApprovalTurnEvent,
	foldWorkspaceApprovalEvent,
} from "./workspace-chat-approval-events";
import {
	applyConversationUpdate,
	applyTurnToConversationSummary,
} from "./workspace-chat-conversation-events";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import { reduceChatQueueEvent } from "./workspace-chat-queue-events";
import type { WorkspaceChatState } from "./workspace-chat-state";
import { reduceTurnCardEvent } from "./workspace-chat-turn-card-events";
import { startChatTurn, turnPlacement } from "./workspace-chat-turn-placement";
import { reduceTurnProgressEvent } from "./workspace-chat-turn-progress-events";
import { addReplyToUsage } from "./workspace-chat-usage";

/**
 * Fold one ledger event for live delivery, replay, or an earlier history page.
 * Ignore a sequence already seen and track the cursor even for other chats.
 */
export function applyWorkspaceChatEvent(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (state.seen.has(event.seq)) return state;
	if (event.type === "conversation.updated") {
		if (event.conversationId === state.conversationId)
			state.seen.add(event.seq);
		return withCursor(applyConversationUpdate(state, event), event);
	}
	if (
		event.type === "assistant.done" &&
		event.usage &&
		state.usageCursor !== null &&
		event.seq > state.usageCursor
	)
		state = addReplyToUsage(
			state,
			event.conversationId,
			event.usage,
			event.seq,
		);

	state = applyTurnToConversationSummary(state, event);
	state = foldWorkspaceApprovalEvent(state, event);
	if (event.conversationId !== state.conversationId)
		return withCursor(state, event);

	const changes = reduceSelectedConversationEvent(state, event);
	state.seen.add(event.seq);
	return {
		...state,
		...changes,
		cursor: Math.max(state.cursor ?? -1, event.seq),
		lastEventAt: Math.max(state.lastEventAt ?? 0, Date.parse(event.at) || 0),
	};
}

function reduceSelectedConversationEvent(
	state: WorkspaceChatState,
	event: Exclude<WorkspaceChatLedgerEvent, { type: "conversation.updated" }>,
): Partial<WorkspaceChatState> {
	switch (event.type) {
		case "turn.started":
			return {
				...reduceChatQueueEvent(state, event),
				turns: startChatTurn(state.turns, event),
			};
		case "message.queued":
		case "message.queue_updated":
		case "message.queue_removed":
		case "message.read":
		case "message.returned":
			return reduceChatQueueEvent(state, event);
		case "conversation.rewound": {
			const gone = new Set(event.turnIds);
			const kept = (row: { turnId: string }) => !gone.has(row.turnId);
			return {
				turns: state.turns.filter((turn) => !gone.has(turn.turnId)),
				queued: state.queued.filter(kept),
				returned: state.returned.filter(kept),
				pendingSend: state.pendingSend,
			};
		}
		case "goal.updated":
			return {
				// An earlier history page must not bring an old goal back.
				...(event.seq > (state.goalSeq ?? -1)
					? { goal: event.goal, goalSeq: event.seq }
					: {}),
				...(event.ended
					? { turns: reduceTurnCardEvent(state.turns, event) }
					: {}),
			};
		case "turn.finished":
			return {
				turns: reduceTurnProgressEvent(state.turns, event),
				...(state.browserView?.turnId === event.turnId
					? { browserView: undefined }
					: {}),
			};
		case "turn.usage":
		case "turn.model":
		case "turn.own_key_fallback":
		case "assistant.delta":
		case "assistant.done":
		case "step.started":
		case "step.finished":
		case "turn.runner":
		case "turn.retrying":
		case "reply.restarted":
			return { turns: reduceTurnProgressEvent(state.turns, event) };
		case "work.card":
		case "work.offer":
		case "investigation.blocked":
		case "investigation.offer_selected":
		case "reminder.posted":
		case "agent_run.ended":
		case "chat_part.updated":
		case "agent_run.question":
		case "question.asked":
		case "schedule.registered":
		case "view.shown":
		case "image.shown":
		case "move.proposed":
		case "other_chat_move.proposed":
		case "connections.proposed":
		case "app_draft.staged":
		case "changes.undone":
		case "connection.requested":
		case "conversation.forked":
		case "conversation.summarized":
		case "conversation.cleared":
			return { turns: reduceTurnCardEvent(state.turns, event) };
		case "tedi_approval.requested":
		case "approval.requested":
		case "approval.decided":
		case "approval.restaged":
		case "approval.executed":
			return applyApprovalTurnEvent(
				state,
				event,
				turnPlacement(state.turns, event),
			);
	}
}

function withCursor(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (state.cursor !== null && event.seq <= state.cursor) return state;
	return { ...state, cursor: event.seq };
}

export function applyWorkspaceChatEvents(
	state: WorkspaceChatState,
	events: readonly WorkspaceChatLedgerEvent[],
): WorkspaceChatState {
	let next = state;
	for (const event of events) next = applyWorkspaceChatEvent(next, event);
	return next;
}
