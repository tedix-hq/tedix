import {
	WORK_STATE_CHANGED_EVENT,
	WorkStateChangedEventSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import type { ChatTurn } from "./workspace-chat-state-types";

export function workReportStatusKey(
	event: Extract<WorkspaceChatLedgerEvent, { type: "turn.started" }>,
): string | undefined {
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
		if (
			!isRecord(payload) ||
			Object.keys(payload).length !== 2 ||
			!isRecord(payload.changes) ||
			Object.keys(payload.changes).length !== 0 ||
			!Array.isArray(payload.events) ||
			!payload.events.length
		)
			return;
		const facts = [];
		for (const row of payload.events) {
			const { data: parsed } = WorkStateChangedEventSchema.safeParse(row);
			const data = parsed?.data;
			if (
				!data ||
				row.name !== WORK_STATE_CHANGED_EVENT ||
				data.work_item_id !== event.runReport.workItemId ||
				data.attempt_outcome !== null ||
				(data.change !== "accepted" && data.change !== "attempt_started")
			)
				return;
			facts.push([data.change, data.attempt_id, data.disposition]);
		}
		return JSON.stringify([event.runReport.workItemId, facts]);
	} catch {
		return;
	}
}

function isSettledStatusReport(turn: ChatTurn) {
	return (
		turn.workReportStatusKey &&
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

export function repeatsWorkReport(previous: ChatTurn, current: ChatTurn) {
	return (
		isSettledStatusReport(previous) &&
		isSettledStatusReport(current) &&
		previous.workReportStatusKey === current.workReportStatusKey &&
		previous.conversationId === current.conversationId &&
		previous.runReport?.title === current.runReport?.title &&
		previous.respondingTediId === current.respondingTediId &&
		previous.answererNote === current.answererNote &&
		previous.reply === current.reply
	);
}
