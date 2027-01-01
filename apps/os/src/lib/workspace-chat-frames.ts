import { GuestBrowserViewSchema } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type {
	ChatBrowserViewFrame,
	WorkspaceChatControlMessage,
	WorkspaceChatLedgerEvent,
	WorkspaceChatServerMessage,
} from "./workspace-chat-protocol";

const LEDGER_TYPES = new Set<WorkspaceChatLedgerEvent["type"]>([
	"turn.started",
	"message.queued",
	"message.queue_updated",
	"message.queue_removed",
	"message.read",
	"message.returned",
	"turn.model",
	"turn.own_key_fallback",
	"turn.usage",
	"assistant.delta",
	"assistant.done",
	"agent_run.ended",
	"chat_part.updated",
	"reminder.posted",
	"work.card",
	"work.offer",
	"investigation.blocked",
	"investigation.offer_selected",
	"agent_run.question",
	"question.asked",
	"step.started",
	"step.finished",
	"conversation.summarized",
	"conversation.rewound",
	"conversation.forked",
	"conversation.cleared",
	"goal.updated",
	"approval.requested",
	"approval.restaged",
	"approval.decided",
	"approval.executed",
	"changes.undone",
	"view.shown",
	"image.shown",
	"schedule.registered",
	"connection.requested",
	"connections.proposed",
	"move.proposed",
	"other_chat_move.proposed",
	"app_draft.staged",
	"tedi_approval.requested",
	"turn.retrying",
	"reply.restarted",
	"turn.runner",
	"turn.finished",
	"conversation.updated",
]);

const CONTROL_TYPES = new Set<WorkspaceChatControlMessage["type"]>([
	"hello",
	"conversation.deleted",
	"history.changed",
	"caught_up",
	"replay.more",
	"turn.accepted",
	"ledger.page",
	"approvals.decided",
	"approval_mode",
	"command_rules",
	"chat_states",
	"chat_pins",
	"staged.output",
	"next_message.suggested",
	"pong",
	"error",
]);

export function isLedgerEvent(
	message: WorkspaceChatServerMessage,
): message is WorkspaceChatLedgerEvent {
	return LEDGER_TYPES.has(message.type as WorkspaceChatLedgerEvent["type"]);
}

/**
 * Structural check on a decoded frame. A frame from an object we do not
 * recognise is dropped, never thrown on: one bad frame must not kill the lane.
 */
export function parseWorkspaceChatServerMessage(
	raw: unknown,
): WorkspaceChatServerMessage | null {
	const data = typeof raw === "string" ? safeJsonParse(raw) : raw;
	if (!data || typeof data !== "object") return null;
	const type = (data as { type?: unknown }).type;
	if (typeof type !== "string") return null;
	if (type === "browser.presentation") {
		const frame = data as Partial<
			Extract<WorkspaceChatControlMessage, { type: "browser.presentation" }>
		>;
		return typeof frame.conversationId === "string" &&
			typeof frame.revision === "string"
			? { type, conversationId: frame.conversationId, revision: frame.revision }
			: null;
	}
	if (type === "browser.view") {
		const frame = data as Partial<ChatBrowserViewFrame>;
		if (
			typeof frame.conversationId !== "string" ||
			typeof frame.turnId !== "string"
		)
			return null;
		const view =
			frame.view === null
				? null
				: GuestBrowserViewSchema.safeParse(frame.view).data;
		return view === undefined
			? null
			: {
					type,
					conversationId: frame.conversationId,
					turnId: frame.turnId,
					view,
				};
	}
	if (LEDGER_TYPES.has(type as WorkspaceChatLedgerEvent["type"])) {
		const event = data as Partial<WorkspaceChatLedgerEvent>;
		if (
			typeof event.seq !== "number" ||
			typeof event.at !== "string" ||
			typeof event.conversationId !== "string"
		)
			return null;
		return event as WorkspaceChatLedgerEvent;
	}
	if (CONTROL_TYPES.has(type as WorkspaceChatControlMessage["type"]))
		return data as WorkspaceChatControlMessage;
	return null;
}

function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}
