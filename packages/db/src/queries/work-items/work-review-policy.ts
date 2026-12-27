import { jsonRead } from "../../core-store/pg-sql";
import { workAttempts, workItems } from "../../schema-pg/core";
import { and, eq, sql } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { getRunnerChecks } from "../runner-policy";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import type { DbQueryClient } from "../../query-client";
import type { WorkItemRiskLevel } from "../../schema/work-item-enums";
import { type WorkItem } from "../../schema/work-items";
import { WorkFactoryError, getScopedWorkItem } from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { reviewDue } from "@tedix/db/queries/work-items/review-findings";
import {
	noOpenCheck,
	createReviewStep,
	reviewProjectStatements,
} from "@tedix/db/queries/work-items/review-steps";
import { reviewEvent } from "./review-event";
import {
	settlementVerification,
	submittedVerificationRefs,
} from "./review-verification";

/** Work needing an authority that the organization's checks keep for its owner. */
export function ownerOnlyCompletionProblem(
	item: Pick<WorkItem, "requiredAuthorities">,
	checks: Pick<RunnerChecks, "ownerOnly">,
): string | undefined {
	const kept = item.requiredAuthorities.find((authority) =>
		checks.ownerOnly.includes(authority),
	);
	return kept
		? `The organization's checks keep Work that needs ${kept} for its owner to complete.`
		: undefined;
}

/** "review" is an older name for "check": both mean one independent check. */
export function normalizeWorkReviewPolicy<
	P extends WorkItemReviewPolicy | undefined,
>(policy: P): P {
	return (policy === "review" ? "check" : policy) as P;
}

const policyOrder: readonly WorkItemReviewPolicy[] = [
	"none",
	"check",
	"approval",
];

export function defaultWorkReviewPolicy(
	risk: WorkItemRiskLevel = "medium",
): WorkItemReviewPolicy {
	// Most Work completes without a separate check; a check is raised
	// explicitly where it pays off (rework rates, organization choice).
	if (risk === "low" || risk === "medium") return "none";
	return "approval";
}

export function workReviewPolicy(item: WorkItem): WorkItemReviewPolicy {
	return item.riskLevel === "critical" || item.metadata?.destructive === true
		? "approval"
		: normalizeWorkReviewPolicy(item.reviewPolicy);
}

export function assertWorkReviewPolicyChange(
	item: WorkItem,
	policy: WorkItemReviewPolicy | undefined,
	actor: { type: string },
) {
	policy = normalizeWorkReviewPolicy(policy);
	const current = normalizeWorkReviewPolicy(item.reviewPolicy);
	if (policy === undefined || policy === current) return;
	if (item.handedInAt || item.reviewOfWorkItemId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Review policy is fixed after hand-in",
		);
	if (
		actor.type !== "user" &&
		policyOrder.indexOf(policy) < policyOrder.indexOf(current)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only a person can lower the review policy",
		);
}

export async function changePendingWorkReviewPolicy(
	db: DbQueryClient,
	item: WorkItem,
	policy: WorkItemReviewPolicy,
	actor: { type: string; id: string },
	at: string,
) {
	if (
		actor.type !== "user" ||
		item.disposition !== "accepted" ||
		!item.handedInAt ||
		item.reviewOfWorkItemId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only a person can change a pending Work review",
		);
	policy = normalizeWorkReviewPolicy(policy);
	const priorPolicy = normalizeWorkReviewPolicy(item.reviewPolicy);
	const queuesCheck =
		policy === "check" &&
		(priorPolicy === "approval" ||
			(!item.reviewWorkItemId && item.reviewRound === 0));
	if (policy === priorPolicy && !queuesCheck) return item;
	if (workReviewPolicy({ ...item, reviewPolicy: policy }) !== policy)
		throw new WorkFactoryError(
			"NOT_READY",
			"Destructive Work requires approval",
		);

	const checks = await getRunnerChecks(db, item.orgId);
	const items = workItems;
	const attempts = workAttempts;
	const completes = policy === "none";
	const replacementId = queuesCheck ? crypto.randomUUID() : null;
	const verification =
		policy === "none" || !item.handedInAttemptId
			? settlementVerification(undefined)
			: settlementVerification(
					undefined,
					await submittedVerificationRefs(db, {
						orgId: item.orgId,
						workItemId: item.id,
						id: item.handedInAttemptId,
					}),
				);
	const reviewerId =
		policy === "approval" && item.accountableOwnerType === "user"
			? item.accountableOwnerId
			: null;
	if (policy === "approval" && !reviewerId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Name a person responsible for approval",
		);
	const reviewWorkItemId =
		policy === "approval" || completes
			? null
			: (replacementId ?? item.reviewWorkItemId);
	const [delivery] = queuesCheck
		? await db
				.select({
					sessionId: attempts.executorSessionId,
					sessionKey: attempts.externalSessionKey,
				})
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, item.orgId),
						eq(attempts.workItemId, item.id),
						eq(attempts.id, item.handedInAttemptId!),
					),
				)
				.limit(1)
		: [];
	if (queuesCheck && !delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The original hand-in Attempt could not be found",
		);

	const update = db
		.update(items)
		.set({
			reviewPolicy: policy,
			reviewerType: reviewerId ? "user" : null,
			reviewerId,
			reviewWorkItemId,
			...(queuesCheck
				? { metadata: { ...item.metadata, reviewMaxRounds: checks.maxRounds } }
				: {}),
			reviewDueAt: completes ? null : reviewDue(at, checks),
			disposition: completes ? "completed" : "accepted",
			completedAt: completes ? at : null,
			updatedAt: at,
			version: item.version + 1,
		})
		.where(
			and(
				eq(items.orgId, item.orgId),
				eq(items.id, item.id),
				eq(items.version, item.version),
				eq(items.disposition, "accepted"),
				// Never point the original at a second check while one is open.
				queuesCheck ? noOpenCheck(db, item) : undefined,
			),
		)
		.returning({ id: items.id });
	const changed = sql`version = ${item.version + 1} AND updated_at = ${at} AND review_policy = ${policy}`;
	const [updated] = await db.batch([
		update,
		reviewEvent(db, {
			item,
			actorId: actor.id,
			at,
			after: changed,
			event: completes
				? "work.completed"
				: priorPolicy === policy
					? "work.review_queued"
					: "work.review_policy_changed",
			payload: {
				priorReviewPolicy: item.reviewPolicy,
				reviewPolicy: policy,
				...(completes ? verification : {}),
				...(replacementId ? { reviewWorkItemId: replacementId } : {}),
			},
		}),
		...(replacementId
			? [
					...reviewProjectStatements(db, item, at),
					createReviewStep(
						db,
						{ ...item, reviewPolicy: policy },
						{
							id: replacementId,
							checks,
							step: "check",
							at,
							after: sql`${items.reviewWorkItemId} = ${replacementId}`,
							excludedSession: delivery,
							excludedLane:
								item.executorType === "external_agent"
									? (item.executorId ?? undefined)
									: undefined,
						},
					),
				]
			: []),
		...(item.reviewWorkItemId && !reviewWorkItemId
			? [
					db
						.update(items)
						.set({
							dispatchState: "held",
							updatedAt: at,
							version: sql`${items.version} + 1`,
						})
						.where(
							and(
								eq(items.orgId, item.orgId),
								eq(items.id, item.reviewWorkItemId),
								eq(items.disposition, "accepted"),
								// A change that nobody reviewed keeps its own Check.
								sql`${jsonRead(items.metadata, ["coversPublished"], "json")} IS NULL`,
								sql`EXISTS (SELECT 1 FROM ${items} WHERE org_id = ${item.orgId} AND id = ${item.id} AND ${changed})`,
							),
						),
				]
			: []),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed before its review policy could be updated",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	if (replacementId) announceCommittedWorkItemChange(item.orgId, replacementId);
	return getScopedWorkItem(db, item.orgId, item.id);
}
