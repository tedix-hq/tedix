import { and, eq, inArray, sql } from "drizzle-orm";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	announceCommittedWorkItemChange,
	noteWorkItemChange,
} from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema-pg/tables/work";
import type { WorkAttempt } from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import { getRunnerChecks } from "../runner-policy";
import { tediTaskTextChanged } from "./attempt-authority";
import {
	ACTIVE_ATTEMPT_STATES,
	getScopedWorkItem,
	WorkFactoryError,
} from "./factory-state";
import { buildHandInStatements } from "./hand-in-statements";
import { publishedChangeReview } from "./publish-review";
import { reviewStepIsOpen } from "./published-without-review";
import { chooseHandInReview } from "./review-level";
import { reviewProjectStatements } from "./review-steps";
import { ownerOnlyCompletionProblem } from "./work-review-policy";

/**
 * Hand in the successful result of an Attempt whose lease expired before
 * anyone settled it. The Attempt stays expired, because its reservations and
 * outcome are already recorded. The Work gets the review that
 * `settleWorkItemAttempt` would have chosen, or completes when none is due.
 * Work that a newer run holds, or whose reviewer sent this result back, stays
 * open for its next hand-in.
 */
export async function handInExpiredAttempt(
	db: DbQueryClient,
	params: { attempt: WorkAttempt; summary?: string; at: string },
): Promise<WorkItem> {
	const { attempt, at } = params;
	const { orgId, workItemId } = attempt;
	const item = await getScopedWorkItem(db, orgId, workItemId);
	if (
		item.disposition !== "accepted" ||
		item.handedInAt ||
		item.reviewOfWorkItemId ||
		item.metadata?.reviewStep
	)
		return item;
	const feedback = item.metadata?.handInFeedback;
	if (isRecord(feedback) && feedback.attemptId === attempt.id) return item;
	if (await tediTaskTextChanged(db, attempt, item)) return item;
	const activeAttempt = and(
		eq(workAttempts.orgId, orgId),
		eq(workAttempts.workItemId, workItemId),
		inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
		sql`(${workAttempts.expiresAt} IS NULL OR ${workAttempts.expiresAt} > ${at})`,
	);
	const [active] = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(activeAttempt)
		.limit(1);
	if (active) return item;
	const checks = await getRunnerChecks(db, orgId);
	const publication = await publishedChangeReview(db, {
		original: item,
		metadata: attempt.metadata,
		at,
	});
	const review = await chooseHandInReview(db, {
		item,
		attempt,
		checks,
		outcome: "succeeded",
		publishedUnchecked: publication.needsCheck,
	});
	const handInCheck = publication.handInCheck(
		review.policy === "check" && !review.publishedOnly,
	);
	const winner = and(
		sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} WHERE ${activeAttempt})`,
		handInCheck.openStepId
			? reviewStepIsOpen(orgId, handInCheck.openStepId)
			: undefined,
	)!;
	const { statements } = await buildHandInStatements(db, {
		item: { ...item, reviewPolicy: review.policy },
		attempt,
		outcome: "succeeded",
		at,
		summary: params.summary,
		review,
		checks,
		winner,
		handInCheck,
	});
	const [first, ...rest] = [
		...reviewProjectStatements(db, item, at),
		...statements,
	];
	noteWorkItemChange(orgId, workItemId);
	if (first) await db.batch([first, ...rest]);
	const handedIn = await getScopedWorkItem(db, orgId, workItemId);
	const waitsForOwner =
		review.policy === "none" && ownerOnlyCompletionProblem(item, checks);
	if (
		handedIn.disposition === "accepted" &&
		!handedIn.handedInAt &&
		!waitsForOwner
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed before its finished result could be handed in",
		);
	if (handedIn.reviewWorkItemId)
		announceCommittedWorkItemChange(orgId, handedIn.reviewWorkItemId);
	return handedIn;
}
