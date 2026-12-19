import type { BatchItem } from "drizzle-orm/batch";
import type { SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkAttempt,
	WorkAttemptOutcome,
} from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import {
	cannotJudgeStatements,
	failedCheckRunStatements,
	reviewVerdictOf,
} from "./check-statements";
import { WorkFactoryError, getScopedWorkItem } from "./factory-state";
import { buildHandInItemStatements } from "./hand-in-item-statements";
import {
	buildDetachedReviewFixStatement,
	buildHandInReviewStatements,
} from "./hand-in-review-statements";
import type { HandInReview } from "./review-level";
import { reviewEvent } from "./review-steps";

export async function buildHandInStatements(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt: WorkAttempt;
		outcome: WorkAttemptOutcome;
		at: string;
		winner: SQL;
		summary?: string;
		laneResult?: JsonValue;
		/** The level chosen from the result, with its one-line reason. */
		review?: HandInReview;
		checks: RunnerChecks;
		ownerCompletionAuthorized?: boolean;
	},
): Promise<{ statements: BatchItem<"sqlite">[]; passParent?: WorkItem }> {
	const { item, attempt, outcome, at, winner, checks } = params;
	if (item.disposition !== "accepted" && item.metadata?.reviewCompletionId)
		return { statements: [] };
	const succeeded = outcome === "succeeded" || outcome === "landed_unverified";
	const check = item.metadata?.reviewStep === "check";
	const reviewOf =
		item.reviewOfWorkItemId ?? (check ? item.parentWorkItemId : null);
	// The verdict, not the run outcome, decides a check. A run that crashed,
	// timed out or returned no verdict is a failed run only.
	const verdict =
		check && outcome === "succeeded"
			? reviewVerdictOf(params.laneResult, item.metadata?.reviewVersion)
			: undefined;
	const original =
		check && reviewOf
			? await getScopedWorkItem(db, item.orgId, reviewOf).catch(
					(error: unknown) => {
						if (error instanceof WorkFactoryError && error.code === "NOT_FOUND")
							return undefined;
						throw error;
					},
				)
			: undefined;
	// A check of closed Work only records its verdict.
	const observe = check && item.metadata?.reviewMode === "observe";
	const detached =
		!original ||
		original.disposition !== "accepted" ||
		original.reviewWorkItemId !== item.id;
	const statements: BatchItem<"sqlite">[] = [];
	if (
		succeeded &&
		(!check ||
			(verdict &&
				(verdict.verdict !== "cannot_judge" || observe || detached))) &&
		!item.handedInAt &&
		item.disposition === "accepted"
	) {
		statements.push(
			...(await buildHandInItemStatements(db, {
				...params,
				check,
				reviewOf,
				verdict,
			})),
		);
	}

	if (check && !verdict) {
		if (["failed", "rejected", "expired"].includes(outcome))
			statements.push(
				...(await failedCheckRunStatements(db, {
					check: item,
					parent: original,
					attempt,
					at,
					winner,
					summary: params.summary,
				})),
			);
		return { statements };
	}
	if (!reviewOf) return { statements };
	if (observe) {
		if (!verdict || !original) return { statements };
		statements.push(
			reviewEvent(db, {
				item: original,
				attempt,
				at,
				event: "work.check_observed",
				changesItem: false,
				after: winner,
				payload: {
					checkWorkItemId: item.id,
					verdict: verdict.verdict,
					wouldBlock: verdict.verdict !== "pass",
					evidence: verdict.evidence ?? null,
					findings: verdict.findings,
				},
			}),
		);
		return { statements };
	}
	if (!check && !succeeded) return { statements };
	const parent = check
		? original
		: await getScopedWorkItem(db, item.orgId, reviewOf);
	if (!parent) return { statements };
	if (verdict?.verdict === "fail")
		statements.push(
			buildDetachedReviewFixStatement(db, {
				item,
				parent,
				checks,
				at,
				winner,
				verdict,
				summary: params.summary,
			}),
		);
	if (parent.disposition !== "accepted" || parent.reviewWorkItemId !== item.id)
		return { statements };
	if (verdict?.verdict === "cannot_judge") {
		statements.push(
			...(await cannotJudgeStatements(db, {
				check: item,
				parent,
				attempt,
				at,
				winner,
				verdict,
				checks,
			})),
		);
		return { statements };
	}

	const review = buildHandInReviewStatements(db, {
		...params,
		parent,
		verdict,
	});
	statements.push(...review.statements);
	return { statements, passParent: review.passParent };
}
