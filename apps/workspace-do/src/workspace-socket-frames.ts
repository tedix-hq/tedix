import type { WireControlFrame } from "./wire-control-frames";

/** Client frame types a diagnostic line may name; anything else is "unknown". */
export const FRAME_TYPES = new Set([
	"subscribe",
	"send_turn",
	"decide_approval",
	"decide_approvals",
	"cancel_turn",
	"change_queued_message",
	"track_work",
	"select_investigation_offer",
	"rename_conversation",
	"archive_conversation",
	"delete_conversation",
	"rewind_conversation",
	"fork_conversation",
	"set_chat_state",
	"set_message_pin",
	"fork_chat",
	"read_ledger",
	"read_staged",
	"set_approval_mode",
	"remove_command_rule",
	"ping",
]);

/** What a chat frame did not do, as the start of one sentence. */
function frameWhat(type: string | undefined) {
	if (type === "remove_command_rule") return "The command rule was not removed";
	if (type === "track_work") return "The Work Item could not be tracked";
	if (type === "select_investigation_offer")
		return "The read-only file search did not start";
	if (type === "set_message_pin") return "The pinned messages did not change";
	if (type === "change_queued_message")
		return "The queued message was not changed";
	if (type === "rewind_conversation") return "The chat was not rewound";
	if (type === "fork_conversation" || type === "fork_chat")
		return "The chat was not forked";
	return type === "send_turn"
		? "Your message was not sent"
		: type === "decide_approval" || type === "decide_approvals"
			? "Your decision was not recorded"
			: type === "cancel_turn"
				? "The reply was not stopped"
				: type === "set_approval_mode"
					? "Your approval mode was not saved"
					: type === "rename_conversation" ||
						  type === "archive_conversation" ||
						  type === "delete_conversation" ||
						  type === "set_chat_state"
						? "The conversation was not changed"
						: "This chat could not be opened";
}

/** What a refused chat frame did not do and why, in one sentence. */
export function refusedFrameText(type: string | undefined, mayView: boolean) {
	return mayView
		? `${frameWhat(type)}: you can view this workspace but not change it. Someone who can edit it can give you edit access.`
		: `${frameWhat(type)}: you no longer have access to this workspace.`;
}

/** A frame not carried out because Tedix could not check access just now. */
export function busyFrameText(type: string | undefined) {
	return `${frameWhat(type)}: Tedix is busy right now. Try again in a moment.`;
}

export function control(ws: WebSocket, frame: WireControlFrame) {
	try {
		ws.send(JSON.stringify(frame));
		return true;
	} catch {
		/* a closed socket is dropped by the runtime */
		return false;
	}
}
