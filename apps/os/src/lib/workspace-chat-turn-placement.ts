import { chatCaption } from "./workspace-chat-caption";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import { workRunChanges } from "./workspace-chat-run-updates";
import type { ChatTurn } from "./workspace-chat-state";

function importedFields(
	event: Extract<WorkspaceChatLedgerEvent, { type: "turn.started" }>,
): Partial<ChatTurn> {
	return {
		...(event.importedFrom ? { importedFrom: event.importedFrom } : {}),
		...(event.importedSender ? { importedSender: event.importedSender } : {}),
		...(event.importPart ? { importPart: event.importPart } : {}),
		...(event.importNextPart ? { importNextPart: event.importNextPart } : {}),
	};
}

function newTurn(
	event: Extract<WorkspaceChatLedgerEvent, { type: "turn.started" }>,
): ChatTurn {
	return {
		turnId: event.turnId,
		conversationId: event.conversationId,
		startedAt: event.at,
		authorId: event.authorId,
		authorKind: event.authorKind,
		respondingTediId: event.respondingTediId ?? null,
		...importedFields(event),
		...(event.answererNote ? { answererNote: event.answererNote } : {}),
		...(event.handedFrom ? { handedFrom: event.handedFrom } : {}),
		...(event.runReport ? { runReport: event.runReport } : {}),
		...(event.commandReport ? { commandReport: event.commandReport } : {}),
		resumedWork: event.resumedWork,
		retryOfTurnId: event.retryOfTurnId,
		text: chatCaption(event),
		...(event.fromAppId ? { fromAppId: event.fromAppId } : {}),
		...(event.asked === "agent" ? { askedByAgent: true as const } : {}),
		requestedModelId: event.requestedModelId,
		ownModel: event.ownModel,
		reasoningEffort: event.reasoningEffort,
		focus: event.focus,
		attachments: event.attachments,
		attachmentSeq: event.seq,
		reply: "",
		replyMessageId: null,
		replyDone: false,
		steps: [],
		approvals: [],
		status: "running",
		finishedAt: null,
		replyKey: `reply-${event.turnId}`,
	};
}

/** A turn referenced before its `turn.started` (out-of-order page edge). */
function placeholderTurn(
	turnId: string,
	event: Pick<WorkspaceChatLedgerEvent, "conversationId" | "at">,
): ChatTurn {
	return {
		turnId,
		conversationId: event.conversationId,
		startedAt: event.at,
		authorId: "",
		authorKind: "person",
		text: "",
		reply: "",
		replyMessageId: null,
		replyDone: false,
		steps: [],
		approvals: [],
		// A delayed update can arrive without its parent turn on this page.
		// Only turn.started establishes that a reply is running.
		status: "partial",
		finishedAt: null,
		replyKey: `reply-${turnId}`,
	};
}

function upsertTurn(
	turns: ChatTurn[],
	turnId: string,
	make: () => ChatTurn,
	patch: (turn: ChatTurn) => ChatTurn,
): ChatTurn[] {
	const index = turns.findIndex((turn) => turn.turnId === turnId);
	if (index === -1) {
		const next = [...turns, patch(make())];
		next.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
		return next;
	}
	const next = turns.slice();
	next[index] = patch(turns[index]!);
	next.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	return next;
}

export function startChatTurn(
	turns: ChatTurn[],
	event: Extract<WorkspaceChatLedgerEvent, { type: "turn.started" }>,
): ChatTurn[] {
	return upsertTurn(
		turns,
		event.turnId,
		() => newTurn(event),
		(turn) => ({
			...turn,
			status: turn.status === "partial" ? "running" : turn.status,
			startedAt: event.at,
			retryOfTurnId: event.retryOfTurnId,
			text: chatCaption(event),
			goalClear: event.goalClear,
			...(event.fromAppId ? { fromAppId: event.fromAppId } : {}),
			...(event.asked === "agent" ? { askedByAgent: true as const } : {}),
			requestedModelId: event.requestedModelId,
			ownModel: event.ownModel,
			reasoningEffort: event.reasoningEffort,
			focus: event.focus,
			...(event.runReport ? { runReport: event.runReport } : {}),
			workRunChanges: workRunChanges(event),
			...(event.commandReport ? { commandReport: event.commandReport } : {}),
			resumedWork: event.resumedWork,
			attachments: event.attachments,
			attachmentSeq: event.seq,
			authorId: event.authorId,
			authorKind: event.authorKind,
			respondingTediId: event.respondingTediId ?? null,
			...importedFields(event),
			...(event.answererNote ? { answererNote: event.answererNote } : {}),
			...(event.handedFrom ? { handedFrom: event.handedFrom } : {}),
		}),
	);
}

export function turnPlacement(
	turns: ChatTurn[],
	event: Pick<WorkspaceChatLedgerEvent, "conversationId" | "at">,
) {
	return (turnId: string) => (patch: (turn: ChatTurn) => ChatTurn) =>
		upsertTurn(turns, turnId, () => placeholderTurn(turnId, event), patch);
}
