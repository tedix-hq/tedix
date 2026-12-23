import type { TurnStatus } from "./workspace-rpc";
import type { ActionClass } from "@tedix/api-contract/utils/approval-holds";
import type { ActorKind } from "./env";

export interface TurnRow {
	turn_id: string;
	conversation_id: string;
	status: TurnStatus;
	actor_id: string;
	actor_kind: ActorKind;
	tedi_id: string | null;
	text: string | null;
	error: string | null;
	first_seq: number | null;
	started_at: string;
	finished_at: string | null;
}

/** The tedi that answers a turn: a picked guest or the tedi that started it. */
export function respondingTediId(turn: TurnRow): string | null {
	return turn.tedi_id ?? (turn.actor_kind === "tedi" ? turn.actor_id : null);
}

/**
 * Who an approval card names: the one who sent the turn and, when a person
 * addressed a tedi, the tedi that will apply the change.
 */
export function approvalParties(turn: TurnRow | undefined) {
	if (!turn) return {};
	return {
		requester: {
			id: turn.actor_id,
			kind:
				turn.actor_kind === "tedi" ? ("tedi" as const) : ("person" as const),
		},
		...(turn.tedi_id ? { actingTediId: turn.tedi_id } : {}),
	};
}

export interface ApprovalRow {
	approval_id: string;
	turn_id: string;
	conversation_id: string;
	step_id: string;
	binding: string;
	method: string;
	args: string;
	resource: string;
	args_hash: string;
	actor_id: string;
	actor_kind: ActorKind;
	tedi_id: string | null;
	/** `expired`: a staged change nobody decided in time. */
	status:
		| "pending"
		| "approved"
		| "sending"
		| "unknown"
		| "denied"
		| "applied"
		| "failed"
		| "expired";
	decided_by: string | null;
	/** Set when the gate held it; see `approval-modes.ts`. */
	action_class: ActionClass | null;
}

/**
 * A message sent while a turn was working. `queued` until that turn reads it
 * (`read`), Stop hands it back (`returned`) or, when the turn ended first, it
 * starts the next turn (`started`).
 */
export interface QueuedMessageRow {
	message_id: string;
	conversation_id: string;
	at: string;
	status:
		| "queued"
		| "next"
		| "editing"
		| "read"
		| "removed"
		| "returned"
		| "started";
	/** The turn it waited for, then the turn that read it. */
	turn_id: string;
	seq: number;
	actor_id: string;
	actor_kind: ActorKind;
	/** What the model reads: the message and its attached files. */
	model_text: string;
	/** JSON `QueuedRequest`. */
	request: string;
}
