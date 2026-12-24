import {
	WORK_STATE_CHANGED_EVENT,
	type PollWorkStateChangesResultSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import {
	WorkAttemptRepositoryLifecycleSchema,
	WorkAttemptSettlementSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type {
	ConversationWorkCard,
	ConversationWorkStatus,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { readWorkChatQuestion } from "@tedix/db/queries/work-items/interactions";
import type { z } from "zod";
import { getDispatcherHealthSettings } from "@tedix/db/queries/work-items/dispatcher-health-settings";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { listWorkItemReadinessProjection } from "@tedix/db/queries/work-items/readiness-projection";
import { getWorkRunBlockWait } from "@tedix/db/queries/work-items/run-block-waits";
import { workspaceLog } from "./log";
import { projectConversationWorkStatus } from "./conversation-work-status";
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

/** After a day in the queue, a card stops describing runners it no longer samples. */
const QUEUE_SAMPLING_MS = 24 * 60 * 60 * 1000;

function diagnosticUnavailable(error: unknown) {
	workspaceLog.warn("Linked Work diagnostics are unavailable", {
		event: "workspace.work_diagnostics_unavailable",
		error,
	});
	return null;
}

export async function readConversationWorkCard(
	db: DbQueryClient,
	item: WorkItem,
	privateUserId: string | null,
	deliveryFor: (attemptId: string) => ConversationWorkStatus["delivery"],
): Promise<{
	card: ConversationWorkCard;
	details: WorkReportDetails;
	reconcileAt?: number;
}> {
	const orgId = item.orgId;
	const now = new Date().toISOString();
	const [attempts, ask, checkAsk, review, settings, runBlock] =
		await Promise.all([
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
			item.reviewWorkItemId &&
				getWorkItemById(db, item.reviewWorkItemId, orgId),
			item.disposition === "accepted" && item.executorType === "external_agent"
				? getDispatcherHealthSettings(db, orgId).catch(diagnosticUnavailable)
				: null,
			item.disposition === "accepted" && item.metadata?.runBlock
				? getWorkRunBlockWait(db, orgId, item.id, now).catch(
						diagnosticUnavailable,
					)
				: null,
		]);
	const attempt = attempts.data[0];
	const freshAfter = settings
		? new Date(
				Date.parse(now) - settings.reportStaleAfterSeconds * 1000,
			).toISOString()
		: now;
	const [reports, projection] = await Promise.all([
		settings
			? listDispatcherHealthReports(db, orgId, freshAfter).catch(
					diagnosticUnavailable,
				)
			: null,
		item.disposition === "accepted" &&
		(!attempt ||
			attempt.runtimeState === "queued" ||
			attempt.runtimeState === "retrying")
			? listWorkItemReadinessProjection(db, {
					orgId,
					workItemIds: [item.id],
					limit: 1,
					observedAt: now,
				}).catch(diagnosticUnavailable)
			: null,
	]);
	const question = ask || checkAsk;
	const queuedMs =
		!attempt && item.acceptedAt
			? Date.parse(now) - Date.parse(item.acceptedAt)
			: NaN;
	const sampleQueue = Boolean(settings && queuedMs < QUEUE_SAMPLING_MS);
	const status = projectConversationWorkStatus({
		item,
		attempt,
		reports: reports ?? [],
		describeRunners: Boolean(reports && sampleQueue),
		wait: question
			? "person"
			: runBlock &&
				  isRecord(item.metadata?.runBlock) &&
				  item.metadata.runBlock.kind === "approval"
				? "approval"
				: Boolean(runBlock),
		readiness: projection?.data[0]?.readiness.state,
		delivery:
			attempt?.outcome && attempt.outcome !== "expired"
				? deliveryFor(attempt.id)
				: null,
		observedAt: now,
		freshAfter,
	});
	const leaseEnd = Date.parse(attempt?.expiresAt ?? "");
	// Runner diagnostics can change without a Work event. Only sample during a
	// known lease, or while a new task is queued, so its runner text can expire.
	const reconcileAt =
		!attempt?.outcome && leaseEnd > Date.parse(now)
			? settings && attempt?.runtimeState === "running"
				? Math.min(leaseEnd, Date.parse(now) + 60_000)
				: leaseEnd
			: settings && sampleQueue
				? Date.parse(now) + settings.reportStaleAfterSeconds * 1000
				: undefined;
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
	const deployment = WorkAttemptRepositoryLifecycleSchema.safeParse(
		attempt?.metadata?.repositoryLifecycle,
	).data?.deployment.status;
	const findings = item.metadata?.reviewFindings;
	return {
		reconcileAt,
		card: {
			status,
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
			...(deployment ? { deployment } : {}),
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
	const { workItemId, status: _status, ...fields } = current.card;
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
