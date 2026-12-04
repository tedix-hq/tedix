import {
	WORK_STATE_CHANGED_EVENT,
	type PollWorkStateChangesResultSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-items";
import { getWorkItemById } from "@tedix/db/queries/work-items/crud";
import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempts";
import { readWorkChatQuestion } from "@tedix/db/queries/work-items/interactions";
import type { z } from "zod";

export type WorkChange = z.infer<
	typeof PollWorkStateChangesResultSchema
>["events"][number];

export function workLinkKey(conversationId: string, workItemId: string) {
	return `work-link:${conversationId}:${workItemId}`;
}

export async function readConversationWorkCard(
	db: DbQueryClient,
	item: WorkItem,
	privateUserId: string | null,
): Promise<{ card: ConversationWorkCard; context: string | null }> {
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
		context:
			[
				attempt?.summary,
				Array.isArray(findings) && findings.length
					? JSON.stringify(findings.slice(0, 3))
					: null,
			]
				.filter(Boolean)
				.join("\n")
				.slice(0, 2_500) || null,
	};
}

export function conversationWorkReport(
	events: WorkChange[],
	card: ConversationWorkCard,
	context: string | null,
) {
	return [
		"Tell the person briefly what changed for this Work Item. Explain a Check verdict when the saved details give a reason. Relay an open question to the person it needs. Never answer for them, change Work, or start a run.",
		`Work Item: /work/items/${card.workItemId}`,
		wrapUntrustedInput(
			JSON.stringify({
				events: events.map((event) => ({
					name: WORK_STATE_CHANGED_EVENT,
					...event,
				})),
				card,
				context,
			}),
			"work_events",
		),
	].join("\n\n");
}
