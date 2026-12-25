import {
	WORK_STATE_CHANGED_EVENT,
	WorkStateChangedEventSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import type { ChatTurn } from "./workspace-chat-state-types";

export type WorkRunChange =
	| "lane_stale"
	| "attempt_expired"
	| "attempt_started";

/**
 * The run changes a Work update reports, in order, when it reports nothing
 * else: a runner stopped answering, its run expired, or a run started.
 * Undefined for updates with any other news, such as a result, a decision, a
 * question or a check.
 */
export function workRunChanges(
	event: Extract<WorkspaceChatLedgerEvent, { type: "turn.started" }>,
): WorkRunChange[] | undefined {
	if (!event.runReport || event.displayText !== "Work update") return;
	// The stored Work report includes source facts separately from the prose.
	// Older or unrecognized report formats stay visible.
	const source =
		/\n<<<external_work_events>>>\n([^\n]+)\n<<<end_external_work_events>>>$/.exec(
			event.text,
		)?.[1];
	if (!source) return;
	try {
		const payload: unknown = JSON.parse(source);
		// A run summary or check findings add a third key.
		if (
			!isRecord(payload) ||
			Object.keys(payload).length !== 2 ||
			!isRecord(payload.changes) ||
			!Array.isArray(payload.events) ||
			!payload.events.length
		)
			return;
		const { attempt, ...otherChanges } = payload.changes;
		if (Object.keys(otherChanges).length) return;
		if (
			attempt !== undefined &&
			(!isRecord(attempt) ||
				attempt.state === "waiting" ||
				(attempt.outcome !== null && attempt.outcome !== "expired"))
		)
			return;
		const changes: WorkRunChange[] = [];
		for (const row of payload.events) {
			const { data: parsed } = WorkStateChangedEventSchema.safeParse(row);
			const data = parsed?.data;
			if (
				!data ||
				row.name !== WORK_STATE_CHANGED_EVENT ||
				data.work_item_id !== event.runReport.workItemId ||
				(data.attempt_outcome !== null && data.attempt_outcome !== "expired") ||
				(data.change !== "lane_stale" &&
					data.change !== "attempt_expired" &&
					data.change !== "attempt_started")
			)
				return;
			changes.push(data.change);
		}
		return changes;
	} catch {
		return;
	}
}

function isPlainRunUpdate(turn: ChatTurn) {
	return (
		turn.workRunChanges &&
		turn.status === "done" &&
		turn.replyDone &&
		turn.reply.trim() &&
		!turn.plainNotice &&
		!turn.steps.length &&
		!turn.approvals.length &&
		!turn.added?.length &&
		!turn.attachments?.length &&
		!turn.agentRunAsk &&
		!turn.investigationBlock &&
		!turn.workCards &&
		!turn.workOffers &&
		!turn.views?.length &&
		!turn.images?.length &&
		!turn.schedules?.length &&
		!turn.connectionRequests?.length &&
		!turn.connectionProposals?.length &&
		!turn.moveProposals?.length &&
		!turn.appDrafts?.length &&
		!turn.tediApprovals?.length &&
		!turn.summarizedEarlier
	);
}

/**
 * Later run updates about a task that already lost its runner, keyed by the
 * visible update they repeat. The first loss starts a group. Any other news
 * about the task ends it, so the next loss is visible again.
 */
export function groupRepeatedRunUpdates(
	turns: readonly ChatTurn[],
	/** Tasks whose updates are listed on their own card. */
	carded: ReadonlySet<string>,
	unreadTurnId: string | undefined,
) {
	const repeated = new Map<string, ChatTurn[]>();
	const open = new Map<string, ChatTurn>();
	for (const turn of turns) {
		const id = turn.runReport?.workItemId;
		if (!id) {
			// Without a card, an update stays below the message it followed.
			for (const task of open.keys()) if (!carded.has(task)) open.delete(task);
			continue;
		}
		if (!isPlainRunUpdate(turn)) {
			open.delete(id);
			continue;
		}
		const first = open.get(id);
		if (
			first &&
			// An unread anchor must remain visible without opening the disclosure.
			turn.turnId !== unreadTurnId &&
			first.respondingTediId === turn.respondingTediId &&
			first.answererNote === turn.answererNote
		)
			repeated.set(first.turnId, [...(repeated.get(first.turnId) ?? []), turn]);
		else if (
			first ||
			turn.workRunChanges?.some((change) => change !== "attempt_started")
		)
			open.set(id, turn);
	}
	return repeated;
}
