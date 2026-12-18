import {
	WORK_STATE_CHANGED_EVENT,
	type PollWorkStateChangesResultSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { readWorkChatQuestion } from "@tedix/db/queries/work-items/interactions";
import type { z } from "zod";
import { RUN_LESSON_INSTRUCTION } from "./run-report";

export type WorkChange = z.infer<
	typeof PollWorkStateChangesResultSchema
>["events"][number];

export type WorkReportDetails = {
	attemptSummary: string | null;
	checkFindings: string | null;
};

export function workLinkKey(conversationId: string, workItemId: string) {
	return `work-link:${conversationId}:${workItemId}`;
}

export async function readConversationWorkCard(
	db: DbQueryClient,
	item: WorkItem,
	privateUserId: string | null,
): Promise<{ card: ConversationWorkCard; details: WorkReportDetails }> {
	const orgId = item.orgId;
	const now = new Date().toISOString();
	const [attempts, ask, checkAsk, review] = await Promise.all([
		listWorkItemAttempts(db, { orgId, workItemId: item.id, limit: 1 }),
		readWorkChatQuestion(db, {
			orgId,
			workItemId: item.id,
			privateUserId,
			now,
		}),
		item.reviewWorkItemId &&
			readWorkChatQuestion(db, {
				orgId,
				workItemId: item.reviewWorkItemId,
				privateUserId,
				now,
			}),
		item.reviewWorkItemId && getWorkItemById(db, item.reviewWorkItemId, orgId),
	]);
	const attempt = attempts.data[0];
	const question = ask || checkAsk;
	const reviewMetadata = review ? review.metadata : null;
	const verdict =
		reviewMetadata?.reviewVerdict ??
		item.metadata?.reviewLastVerdict ??
		item.metadata?.reviewVerdict;
	const block = reviewMetadata?.runBlock;
	const blockedCheck =
		review &&
		reviewMetadata?.reviewStep === "check" &&
		isRecord(block) &&
		block.version === review.version;
	const check = blockedCheck
		? "cannot_judge"
		: isRecord(verdict) && typeof verdict.verdict === "string"
			? verdict.verdict
			: item.reviewWorkItemId
				? "pending"
				: null;
	const settlement = WorkAttemptSettlementSchema.safeParse(
		attempt?.metadata?.settlement,
	).data;
	const findings = item.metadata?.reviewFindings;
	return {
		card: {
			workItemId: item.id,
			title: item.title,
			disposition: item.disposition,
			attempt: attempt
				? {
						id: attempt.id,
						state: attempt.runtimeState,
						outcome: attempt.outcome,
					}
				: null,
			landed:
				attempt?.outcome === "landed_unverified" ||
				settlement?.mode === "commit" ||
				settlement?.mode === "existing_commits" ||
				settlement?.mode === "repository_commit" ||
				settlement?.mode === "verified_existing",
			check,
			waiting: question
				? { prompt: question.prompt?.slice(0, 1000) ?? null }
				: null,
		},
		details: {
			attemptSummary: attempt?.summary?.slice(0, 2_500) || null,
			checkFindings:
				Array.isArray(findings) && findings.length
					? JSON.stringify(findings.slice(0, 3)).slice(0, 2_500)
					: null,
		},
	};
}

export function settledAttemptId(card: ConversationWorkCard) {
	const attempt = card.attempt;
	return attempt?.outcome && attempt.outcome !== "expired"
		? attempt.id
		: undefined;
}

export function conversationWorkReport(
	events: WorkChange[],
	previous: { card: ConversationWorkCard; details?: WorkReportDetails },
	current: { card: ConversationWorkCard; details: WorkReportDetails },
) {
	const { workItemId, ...fields } = current.card;
	const changes = Object.fromEntries(
		Object.entries(fields).filter(
			([key, value]) =>
				JSON.stringify(value) !==
				JSON.stringify(previous.card[key as keyof typeof fields]),
		),
	);
	const { attemptSummary, checkFindings } = current.details;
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
		...(lessonAttemptId ? [RUN_LESSON_INSTRUCTION] : []),
		`Work Item: /work/items/${workItemId}`,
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
