import {
	WORK_STATE_CHANGED_EVENT,
	type PollWorkStateChangesResultSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import { FINISHED_WORK_REPLY_GUIDANCE } from "@tedix/api-contract/utils/finished-work-reply";
import { BILLING_FIGURES_PATH } from "@tedix/api-contract/utils/billing-figure-tools";
import {
	billingEvidence,
	hasOwner,
} from "@tedix/api-contract/utils/billing-evidence";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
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

const MONEY = String.raw`([$€£])(\d+(?:\.\d{1,2})?)(?!\w|[.,]\d)`;
const BUDGET = new RegExp(`${MONEY}[*_]*\\s+[*_]*budget\\b`, "i");
const TOTAL = new RegExp(`\\btotal\\b[\\s:*–—-]*${MONEY}`, "i");
const REMAINING = new RegExp(`\\bremaining\\b[\\s:*–—-]*${MONEY}`, "i");
const cents = (amount: string) => Math.round(Number(amount) * 100);

/** Keep a customer budget and the difference from its visible total. */
export function visibleWorkReport(
	message: string,
	task: string,
	summary: string | null,
): string {
	const projected = withoutWorkFigures(message);
	if (
		projected === message ||
		!summary ||
		hasOwner(summary) ||
		billingEvidence(summary, "amount") ||
		withoutQuotedAnswers(summary) !== summary
	)
		return projected;
	const budget = BUDGET.exec(summary);
	const total = TOTAL.exec(summary);
	const remaining = REMAINING.exec(summary);
	if (
		!budget ||
		!total ||
		!remaining ||
		!projected.includes(total[0]) ||
		total[1] !== budget[1] ||
		remaining[1] !== budget[1]
	)
		return projected;
	const publicTask = withoutQuotedAnswers(task);
	const budgetAmount = budget[1]! + budget[2];
	if (
		!Array.from(publicTask.matchAll(new RegExp(MONEY, "g"))).some(
			(match) => match[0] === budgetAmount,
		)
	)
		return projected;
	const limit = cents(budget[2]!);
	if (
		!Number.isSafeInteger(limit) ||
		limit - cents(total[2]!) !== cents(remaining[2]!)
	)
		return projected;

	// The saved-text projection expands escaped newlines when it redacts a
	// report. Change only the exact projected field, and only if those two
	// amounts account for the entire difference. Keep all sibling redactions.
	const notice = `[see ${BILLING_FIGURES_PATH}]`;
	const withRemainderHidden = summary.replace(REMAINING, (match) =>
		match.replace(new RegExp(MONEY), notice),
	);
	const bothHidden = withRemainderHidden.replace(BUDGET, (match) =>
		match.replace(new RegExp(MONEY), notice),
	);
	const field = (text: string) => `"attemptSummary":"${text}"`;
	const original = `"attemptSummary":${JSON.stringify(summary)}`;
	if (!message.includes(original)) return projected;
	for (const hidden of [bothHidden, withRemainderHidden]) {
		const prior = field(hidden);
		if (projected.includes(prior))
			return projected.replace(prior, () => original);
	}
	return projected;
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
		...(lessonAttemptId ? [RUN_LESSON_INSTRUCTION] : []),
		`Work Item: /work/items/${workItemId}`,
		...(checkWorkItemId ? [`Check: /work/items/${checkWorkItemId}`] : []),
		wrapUntrustedInput(
			JSON.stringify({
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
			"work_events",
		),
	].join("\n\n");
	return { message, lessonAttemptId };
}
