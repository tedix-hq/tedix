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
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { readWorkChatQuestion } from "@tedix/db/queries/work-items/interaction-reads";
import { getWorkUsageHold } from "@tedix/db/queries/work-items/comments";
import { getDispatcherHealthSettings } from "@tedix/db/queries/work-items/dispatcher-health-settings";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { listWorkItemReadinessProjection } from "@tedix/db/queries/work-items/readiness-projection";
import { getWorkRunBlockWait } from "@tedix/db/queries/work-items/run-block-waits";
import { workspaceLog } from "./log";
import { projectConversationWorkStatus } from "./conversation-work-status";
import type { WorkReportDetails } from "./conversation-work-report";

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
	privateSubject: string | null,
	deliveryFor: (attemptId: string) => ConversationWorkStatus["delivery"],
): Promise<{
	card: ConversationWorkCard;
	details: WorkReportDetails;
	review: WorkItem | null;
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
				privateSubject,
				now,
			}),
			item.reviewWorkItemId &&
				readWorkChatQuestion(db, {
					orgId,
					workItemId: item.reviewWorkItemId,
					privateSubject,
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
	const [reports, projection, usageHold] = await Promise.all([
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
		item.disposition === "accepted" &&
		item.executorType === "external_agent" &&
		!attempt
			? getWorkUsageHold(db, item, now).catch(diagnosticUnavailable)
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
		usageHold,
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
	const sampleAt =
		!attempt?.outcome && leaseEnd > Date.parse(now)
			? settings && attempt?.runtimeState === "running"
				? Math.min(leaseEnd, Date.parse(now) + 60_000)
				: leaseEnd
			: settings && sampleQueue
				? Date.parse(now) + settings.reportStaleAfterSeconds * 1000
				: undefined;
	const reconcileAt = usageHold
		? Math.min(sampleAt ?? Infinity, Date.parse(usageHold.retryAt))
		: sampleAt;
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
		review: review || null,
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
				? {
						prompt: withoutWorkFigures(question.prompt)?.slice(0, 1000) ?? null,
					}
				: null,
		},
		details: {
			checkWorkItemId:
				isRecord(item.metadata?.reviewLastVerdict) &&
				typeof item.metadata.reviewLastVerdict.checkWorkItemId === "string"
					? item.metadata.reviewLastVerdict.checkWorkItemId
					: null,
			attemptSummary: attempt?.summary?.slice(0, 2_500) || null,
			checkFindings:
				Array.isArray(findings) && findings.length
					? JSON.stringify(findings.slice(0, 3)).slice(0, 2_500)
					: null,
		},
	};
}
