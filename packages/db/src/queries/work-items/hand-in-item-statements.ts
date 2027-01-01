import { workItemComments, workItems } from "../../schema-pg/tables/work";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkAttempt,
	WorkAttemptOutcome,
} from "../../schema/work-attempts";
import { type WorkItem } from "../../schema/work-items";
import type { ReviewVerdict } from "./check-statements";
import { WorkFactoryError } from "./factory-state";
import {
	originalEvidence,
	resultVersionOf,
	sessionOf,
} from "./hand-in-delivery";
import { postedReviewFindings, reviewDue } from "./review-findings";
import type { HandInCheck } from "./publish-review";
import type { HandInReview } from "./review-level";
import { reviewEvent } from "./review-event";
import { createReviewStep } from "./review-steps";
import {
	settlementVerification,
	submittedVerificationRefs,
} from "./review-verification";
import {
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "./work-review-policy";

/** The one-line reason an escalated hand-in shows on its item. */
function reviewReasonComment(
	db: DbQueryClient,
	params: { item: WorkItem; attempt: WorkAttempt; at: string; body: string },
) {
	const items = workItems;
	const comments = workItemComments;
	const { item, attempt, at } = params;
	return db
		.insert(
			comments,
			"id",
			"orgId",
			"workItemId",
			"authorType",
			"body",
			"createdAt",
		)
		.select(
			db
				.select({
					id: sql<string>`${`${attempt.id}:review-level`}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					authorType: sql<"system">`'system'`.as("author_type"),
					body: sql<string>`${params.body.slice(0, 500)}`.as("body"),
					createdAt: sql<string>`${at}`.as("created_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version + 1),
						sql`handed_in_attempt_id = ${attempt.id}`,
					),
				),
		)
		.onConflictDoNothing();
}

export async function buildHandInItemStatements(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt: WorkAttempt;
		at: string;
		winner: SQL;
		outcome: WorkAttemptOutcome;
		reviewOf: string | null;
		check: boolean;
		verdict: ReviewVerdict | undefined;
		checks: RunnerChecks;
		laneResult?: JsonValue;
		review?: HandInReview;
		ownerCompletionAuthorized?: boolean;
		handInCheck: HandInCheck;
	},
): Promise<{ statements: BatchItem<"sqlite">[]; checkId: string | null }> {
	const {
		item,
		attempt,
		at,
		winner,
		outcome,
		reviewOf,
		check,
		verdict,
		checks,
	} = params;
	const items = workItems;
	// A review step is never itself reviewed.
	const policy = check || reviewOf ? "none" : workReviewPolicy(item);
	const ownerCloseout =
		policy === "none" &&
		!check &&
		!reviewOf &&
		!params.ownerCompletionAuthorized
			? ownerOnlyCompletionProblem(item, checks)
			: undefined;
	const completes = policy === "none" && !ownerCloseout;
	const verification =
		completes && outcome === "succeeded"
			? settlementVerification(
					params.laneResult,
					await submittedVerificationRefs(db, attempt),
				)
			: settlementVerification(undefined);
	const needsCheck = policy === "check";
	const stepId = needsCheck
		? (params.handInCheck.openStepId ?? crypto.randomUUID())
		: null;
	const reviewerId =
		policy === "approval"
			? item.reviewerType === "user"
				? item.reviewerId
				: item.accountableOwnerType === "user"
					? item.accountableOwnerId
					: null
			: null;
	if (policy === "approval" && !reviewerId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Name a person as the accountable owner before handing in Work that requires approval",
		);
	const statements: BatchItem<"sqlite">[] = [
		db
			.update(items)
			.set({
				reviewPolicy: policy,
				...(!check &&
				!reviewOf &&
				params.review?.appliedHighRiskWrite &&
				item.riskLevel !== "critical" &&
				item.riskLevel !== "high"
					? {
							riskLevel: "high" as const,
							admissionSpecRevision: crypto.randomUUID(),
						}
					: {}),
				handedInAt: ownerCloseout ? null : at,
				handedInAttemptId: ownerCloseout ? null : attempt.id,
				reviewWorkItemId: completes ? null : stepId,
				reviewDueAt: completes || ownerCloseout ? null : reviewDue(at, checks),
				reviewerType: reviewerId ? "user" : null,
				reviewerId,
				disposition: completes ? "completed" : "accepted",
				completedAt: completes ? at : null,
				dispatchState: "held",
				...(verdict || needsCheck
					? {
							metadata: {
								...item.metadata,
								...(verdict ? { reviewVerdict: verdict } : {}),
								...(needsCheck ? { reviewMaxRounds: checks.maxRounds } : {}),
							},
						}
					: {}),
				version: sql`${items.version} + 1`,
				updatedAt: at,
			})
			.where(
				and(
					eq(items.id, item.id),
					eq(items.orgId, item.orgId),
					eq(items.version, item.version),
					eq(items.disposition, "accepted"),
					isNull(items.handedInAt),
					winner,
				),
			),
		reviewEvent(db, {
			item,
			attempt,
			at,
			event: ownerCloseout
				? "work.completion_required"
				: completes
					? "work.completed"
					: "work.handed_in",
			after: ownerCloseout ? winner : sql`handed_in_attempt_id = ${attempt.id}`,
			payload: {
				...(ownerCloseout ? { reason: ownerCloseout } : {}),
				reviewPolicy: policy,
				reviewWorkItemId: stepId,
				...(verdict ? { verdict: verdict.verdict } : {}),
				...(params.review
					? {
							reviewReason: params.review.reason,
							reviewEvidence: params.review.evidence,
							unverifiedRounds: params.review.unverifiedRounds,
						}
					: {}),
				...(completes ? verification : {}),
			},
		}),
	];
	if (params.review && (policy === "approval" || needsCheck))
		statements.push(
			reviewReasonComment(db, {
				item,
				attempt,
				at,
				body: `${policy === "approval" ? "Needs approval" : "Sent to an independent check"}: ${params.review.reason}`,
			}),
		);
	if (stepId && !params.handInCheck.openStepId)
		statements.push(
			createReviewStep(db, item, {
				checks,
				id: stepId,
				step: "check",
				at,
				evidence: originalEvidence(attempt),
				version: resultVersionOf(attempt, params.handInCheck.commits),
				published: params.handInCheck.published,
				posted: postedReviewFindings(item),
				after: sql`review_work_item_id = ${stepId}`,
				excludedSession: sessionOf(attempt),
				excludedLane:
					attempt.executorType === "external_agent"
						? item.executorId === "any-local"
							? attempt.externalSessionKey?.split(":", 1)[0]
							: (item.executorId ?? undefined)
						: undefined,
			}),
		);
	return { statements, checkId: stepId };
}
