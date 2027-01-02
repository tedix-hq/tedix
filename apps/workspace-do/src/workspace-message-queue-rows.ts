import type { ActorKind } from "./env";
import type { WireEventBody } from "./wire-events";
import type { QueuedMessageRow, TurnRow } from "./workspace-chat-rows";
import type { DecisionNote, QueuedRequest } from "./workspace-message-queue";
import type { WorkspaceStorage } from "./runtime";

/** Use the send time even if the message was read later or started a new turn. */
export function queuedPersonMessageAt(
	store: WorkspaceStorage,
	turnId: string,
	person: string,
) {
	const [message] = store.exec<Pick<QueuedMessageRow, "at">>(
		`SELECT at FROM queued_messages
		 WHERE actor_kind = 'user' AND actor_id = ?
		   AND ((turn_id = ? AND status = 'read') OR (message_id = ? AND status = 'started'))
		   AND json_extract(request, '$.shown.fromAppId') IS NULL
		 ORDER BY at DESC LIMIT 1`,
		person,
		turnId,
		turnId,
	);
	return message ? Date.parse(message.at) : undefined;
}

/** What `sendTurn` answers for a message held for the working turn. */
export function queuedReceipt(message: QueuedMessageRow) {
	return {
		turnId: message.turn_id,
		conversationId: message.conversation_id,
		seq: message.seq,
		queued: true as const,
	};
}

export interface QueueMessageInput {
	actorId: string;
	actorKind: ActorKind;
	modelText: string;
	request: QueuedRequest;
}

export function createQueuedMessageRow(
	working: TurnRow,
	messageId: string,
	now: string,
	message: QueueMessageInput,
): QueuedMessageRow {
	return {
		message_id: messageId,
		conversation_id: working.conversation_id,
		at: now,
		status: "queued",
		turn_id: working.turn_id,
		seq: 0,
		actor_id: message.actorId,
		actor_kind: message.actorKind,
		model_text: message.modelText,
		request: JSON.stringify(message.request),
	};
}

export function readQueuedRequest(message: QueuedMessageRow): QueuedRequest {
	return JSON.parse(message.request) as QueuedRequest;
}

export function editQueuedRequest(message: QueuedMessageRow, text: string) {
	const request = readQueuedRequest(message);
	let modelText = message.model_text;
	if (text !== (request.shown.displayText ?? request.shown.text)) {
		modelText = text + modelText.slice(request.input.text.trim().length);
		request.input.text = text;
		request.shown.text = text;
		delete request.input.denialAcknowledgment;
		delete request.displayText;
		delete request.shown.displayText;
	}
	return { request, modelText };
}

export function queuedChangeEvent(
	message: QueuedMessageRow,
	request: QueuedRequest,
	status: "queued" | "next" | "editing",
): Extract<WireEventBody, { type: "message.queue_updated" }> {
	return {
		type: "message.queue_updated",
		turnId: message.turn_id,
		messageId: message.message_id,
		queuedAt: message.at,
		queuedSeq: message.seq,
		next: status === "next",
		...(status === "editing" ? { editing: true } : {}),
		...request.shown,
	};
}

export function formatDecisionNotes(notes: DecisionNote[]) {
	return {
		actorId: notes.at(-1)!.by,
		text: notes.map((note) => note.text).join("\n"),
		displayText: notes.map((note) => note.displayText).join(" "),
		tediId: notes[0]?.tediId,
		originTurnIds: [
			...new Set(notes.flatMap((note) => note.originTurnIds ?? [])),
		],
	};
}
