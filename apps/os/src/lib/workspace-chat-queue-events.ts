import { chatCaption } from "./workspace-chat-caption";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import type {
	ChatQueuedMessage,
	WorkspaceChatState,
} from "./workspace-chat-state";
import { turnPlacement } from "./workspace-chat-turn-placement";

type QueueEvent = Extract<
	WorkspaceChatLedgerEvent,
	{
		type:
			| "turn.started"
			| "message.queued"
			| "message.queue_updated"
			| "message.queue_removed"
			| "message.read"
			| "message.returned";
	}
>;

export function reduceChatQueueEvent(
	state: WorkspaceChatState,
	event: QueueEvent,
) {
	let turns = state.turns;
	let pendingSend = state.pendingSend;
	let queued = state.queued;
	let removedQueued = state.removedQueued;
	let returned = state.returned;
	const settled = (messageId: string) =>
		removedQueued.has(messageId) ||
		returned.some((message) => message.messageId === messageId) ||
		turns.some(
			(turn) =>
				turn.turnId === messageId ||
				turn.added?.some((message) => message.messageId === messageId),
		);
	const unqueue = (messageId: string) => {
		if (queued.some((message) => message.messageId === messageId))
			queued = queued.filter((message) => message.messageId !== messageId);
		if (pendingSend?.clientTurnId === messageId) pendingSend = null;
	};
	switch (event.type) {
		case "turn.started":
			// A message the working turn never read starts this turn instead.
			unqueue(event.turnId);
			break;
		case "message.queued":
		case "message.queue_updated": {
			if (pendingSend?.clientTurnId === event.messageId) pendingSend = null;
			// An older history page must not bring back a message already settled.
			if (
				!settled(event.messageId) &&
				!queued.some(
					(message) =>
						message.messageId === event.messageId &&
						(message.queueSeq ?? -1) >= event.seq,
				)
			)
				queued = [
					...queued.filter((message) => message.messageId !== event.messageId),
					queuedMessage(event),
				].sort(
					(a, b) =>
						Number(!!b.next) - Number(!!a.next) || a.at.localeCompare(b.at),
				);
			break;
		}
		case "message.queue_removed":
			unqueue(event.messageId);
			removedQueued = new Set([...removedQueued, event.messageId]);
			break;
		case "message.read":
			unqueue(event.messageId);
			turns = turnPlacement(turns, event)(event.turnId)((turn) =>
				turn.added?.some((message) => message.messageId === event.messageId)
					? turn
					: {
							...turn,
							added: [...(turn.added ?? []), queuedMessage(event)].sort(
								(a, b) => a.at.localeCompare(b.at),
							),
						},
			);
			break;
		case "message.returned":
			unqueue(event.messageId);
			if (!returned.some((message) => message.messageId === event.messageId))
				returned = [...returned, queuedMessage(event)];
			break;
	}
	return { turns, pendingSend, queued, removedQueued, returned };
}

function queuedMessage(
	event: Extract<
		WorkspaceChatLedgerEvent,
		{
			type:
				| "message.queued"
				| "message.queue_updated"
				| "message.read"
				| "message.returned";
		}
	>,
): ChatQueuedMessage {
	return {
		messageId: event.messageId,
		turnId: event.turnId,
		text: chatCaption(event),
		at: event.type === "message.queue_updated" ? event.queuedAt : event.at,
		authorId: event.authorId,
		authorKind: event.authorKind,
		focus: event.focus,
		...(event.delivery ? { delivery: event.delivery } : {}),
		...(event.type === "message.queued" ||
		event.type === "message.queue_updated"
			? { queueSeq: event.seq }
			: {}),
		...(event.type === "message.queue_updated"
			? { next: event.next, ...(event.editing ? { editing: true } : {}) }
			: {}),
		...(event.attachments?.length
			? {
					attachments: event.attachments,
					attachmentSeq:
						event.type === "message.queue_updated"
							? event.queuedSeq
							: event.seq,
					conversationId: event.conversationId,
				}
			: {}),
	};
}
