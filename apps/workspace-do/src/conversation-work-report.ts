import {
	WORK_STATE_CHANGED_EVENT,
	type PollWorkStateChangesResultSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import { FINISHED_WORK_REPLY_GUIDANCE } from "@tedix/api-contract/utils/finished-work-reply";
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { z } from "zod";
import { RUN_LESSON_INSTRUCTION } from "./run-report";

export type WorkChange = z.infer<
	typeof PollWorkStateChangesResultSchema
>["events"][number];

export type WorkReportDetails = {
	attemptSummary: string | null;
	checkFindings: string | null;
	/** The Check whose verdict the Work Item carries. */
	checkWorkItemId?: string | null;
};

export function settledAttemptId(card: ConversationWorkCard) {
	const attempt = card.attempt;
	return attempt?.outcome && attempt.outcome !== "expired"
		? attempt.id
		: undefined;
}

/** Read the queued report as JSON so summary line breaks stay inside its field. */
export function visibleWorkReport(message: string): string {
	const facts =
		/(?<=\n<<<external_work_events>>>\n)[^\n]*(?=\n<<<end_external_work_events>>>$)/;
	return facts.test(message)
		? message.replace(facts, (json) => withoutWorkFigures(json))
		: withoutWorkFigures(message);
}

export function conversationWorkReport(
	events: WorkChange[],
	previous: { card: ConversationWorkCard; details?: WorkReportDetails },
	current: { card: ConversationWorkCard; details: WorkReportDetails },
) {
	const {
		workItemId,
		status: _status,
		notice: _notice,
		...fields
	} = current.card;
	const changes = Object.fromEntries(
		Object.entries(fields).filter(
			([key, value]) =>
				JSON.stringify(value) !==
				JSON.stringify(previous.card[key as keyof typeof fields]),
		),
	);
	const { attemptSummary, checkFindings, checkWorkItemId } = current.details;
	const attemptId = settledAttemptId(current.card);
	const settled = attemptId !== settledAttemptId(previous.card);
	const checked = events.some((event) =>
		["check_observed", "check_failed", "check_cannot_judge"].includes(
			event.data.change,
		),
	);
	const lessonAttemptId = settled && attemptSummary ? attemptId : undefined;
	const message = [
		"Give a brief update about only the new changes listed below. Explain a new Check verdict if new findings give a reason. Relay a newly opened or changed question. Never answer for the person, change Work, or start a run.",
		FINISHED_WORK_REPLY_GUIDANCE,
		...(lessonAttemptId
			? [
					"Use attemptSummary as the run's result. If it contains the answer the task asked for, put that answer first, including its figures and units.",
				]
			: []),
		...(lessonAttemptId ? [RUN_LESSON_INSTRUCTION] : []),
		`Work Item: /work/items/${workItemId}`,
		...(checkWorkItemId ? [`Check: /work/items/${checkWorkItemId}`] : []),
		wrapUntrustedInput(
			JSON.stringify(
				withoutWorkFigures({
					events: events.map((event) => ({
						name: WORK_STATE_CHANGED_EVENT,
						...event,
					})),
					changes,
					...(attemptSummary &&
					(lessonAttemptId ||
						(changes.attempt &&
							attemptSummary !== previous.details?.attemptSummary))
						? { attemptSummary }
						: {}),
					...(checkFindings &&
					checked &&
					checkFindings !== previous.details?.checkFindings
						? { checkFindings }
						: {}),
				}),
			),
			"work_events",
		),
	].join("\n\n");
	return { message, lessonAttemptId };
}
