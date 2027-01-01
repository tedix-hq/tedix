/**
 * The messages of a person's chat that only their workspace has: what they
 * wrote on the chat screen between two messages sent from outside it.
 */
import { optionalString } from "@tedix/worker-kit/text";
import { chatWorkspaceId } from "../rpc/routers/kernel/conversation-ids";
import { nonNullRecord } from "../rpc/routers/kernel/runtime-shared";
import { requireWorkspaceRuntime } from "./workspace-runtime";

/** The newest stored events read for one turn; each message takes a few. */
const EVENT_LIMIT = 500;

export type ChatScreenTurn = {
	turnId: string;
	question: string;
	answer: string;
	at: number;
};

export type ChatScreenHistory = {
	turns: ChatScreenTurn[];
	/** Messages the person took out of the chat with "Edit from here". */
	removedTurnIds: Set<string>;
	/** The read reached the chat's first message. */
	complete: boolean;
};

/** Null when the conversation is no workspace chat. */
export async function readChatScreenHistory(
	env: object,
	input: { organizationId: string; conversationId: string },
): Promise<ChatScreenHistory | null> {
	const workspaceId = chatWorkspaceId(input.conversationId);
	if (!workspaceId) return null;
	const scope = { organizationId: input.organizationId, workspaceId };
	const chatId = input.conversationId.slice(
		input.conversationId.lastIndexOf(":") + 1,
	);
	const runtime = requireWorkspaceRuntime(env);
	const events = await runtime.readLedger(scope, chatId, {
		limit: EVENT_LIMIT,
	});
	const first = nonNullRecord(events[0])?.seq;
	const older =
		typeof first === "number"
			? await runtime.readLedger(scope, chatId, { before: first, limit: 1 })
			: [];
	return chatScreenHistory(events, older.length === 0);
}

export function chatScreenHistory(
	events: readonly unknown[],
	complete: boolean,
): ChatScreenHistory {
	const turns = new Map<string, ChatScreenTurn>();
	const removedTurnIds = new Set<string>();
	for (const stored of events) {
		const event = nonNullRecord(stored);
		if (event?.type === "conversation.rewound" && Array.isArray(event.turnIds))
			for (const id of event.turnIds) removedTurnIds.add(String(id));
		const turnId = optionalString(event?.turnId);
		if (!event || !turnId) continue;
		if (event.type === "turn.started")
			turns.set(turnId, {
				turnId,
				question: optionalString(event.text) ?? "",
				answer: "",
				at: Date.parse(String(event.at)),
			});
		const turn = turns.get(turnId);
		if (!turn) continue;
		if (event.type === "assistant.done")
			turn.answer = optionalString(event.text) ?? turn.answer;
		// What a turn read from the person's own accounts stays in that turn.
		if (event.personalRead === true) turns.delete(turnId);
	}
	for (const turnId of removedTurnIds) turns.delete(turnId);
	return { turns: [...turns.values()], removedTurnIds, complete };
}
