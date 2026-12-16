import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { getRunnerChecks } from "../runner-policy";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import { getWorkRunBlockWait } from "./run-block-waits";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkItem,
	workItems as d1WorkItems,
	workAttempts as d1WorkAttempts,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import {
	ACTIVE_ATTEMPT_STATES,
	WorkFactoryError,
	getScopedWorkItem,
} from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import {
	originalEvidence,
	resultVersionOf,
	sessionOf,
} from "./hand-in-delivery";
import { workReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import {
	reviewDue,
	reviewRoundCap,
	postedReviewFindings,
} from "@tedix/db/queries/work-items/review-findings";
import {
	textOf,
	reviewEvent,
	noOpenCheck,
	createReviewStep,
	latestReviewDelivery,
} from "@tedix/db/queries/work-items/review-steps";

/**
 * Independence is a different session (a fresh context), not a different
 * runner identity: one identity can cover every model on a machine, and an
 * organization with one runner must still be able to review its own Work.
 */
export function isReviewExcludedSession(
	item: Pick<WorkItem, "metadata">,
	executor: { sessionId?: string | null; sessionKey?: string | null },
): boolean {
	const m = item.metadata;
	return (
		(!!executor.sessionId &&
			m?.reviewExcludedSessionId === executor.sessionId) ||
		(!!executor.sessionKey &&
			m?.reviewExcludedSessionKey === executor.sessionKey)
	);
}

export function awaitsEscalatedReviewDecision(item: WorkItem) {
	const policy = workReviewPolicy(item);
	return (
		item.disposition === "accepted" &&
		item.handedInAt &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep &&
		policy === "check" &&
		item.reviewRound > reviewRoundCap(item) &&
		(!item.reviewWorkItemId ||
			item.reviewWorkItemId !== item.metadata?.reviewExtraCheckId)
	);
}

export async function decideEscalatedWorkReview(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	decision: { action: "close" | "recheck"; reason: string },
	at: string,
) {
	if (
		item.accountableOwnerType !== "user" ||
		item.accountableOwnerId !== actorId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only the accountable owner can decide",
		);
	if (!awaitsEscalatedReviewDecision(item))
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is not waiting for an escalated review decision",
		);

	const checks = await getRunnerChecks(db, item.orgId);
	const pending = item.reviewWorkItemId
		? await getScopedWorkItem(db, item.orgId, item.reviewWorkItemId)
		: undefined;
	if (
		pending &&
		(pending.reviewOfWorkItemId !== item.id ||
			pending.metadata?.reviewStep !== "fix" ||
			(pending.disposition !== "completed" &&
				pending.disposition !== "cancelled" &&
				(pending.disposition !== "accepted" ||
					pending.dispatchState !== "held")))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Wait for the current review or fix to finish",
		);
	const heldFix = pending?.disposition === "accepted" ? pending : undefined;

	const recheck = decision.action === "recheck";
	const delivery = recheck ? await latestReviewDelivery(db, item) : undefined;
	if (recheck && !delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The delivery Attempt could not be found",
		);

	const version = delivery ? resultVersionOf(delivery) : undefined;
	const lastVerdict = item.metadata?.reviewLastVerdict;
	const priorVersion = isRecord(lastVerdict)
		? textOf(lastVerdict.version, 1000)
		: undefined;
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const decisionId = crypto.randomUUID();
	const checkId = recheck ? decisionId : null;
	const noActiveAttempt = (workItemId: string) => sql`NOT EXISTS (
		SELECT 1 FROM ${attempts}
		WHERE ${and(
			eq(attempts.orgId, item.orgId),
			eq(attempts.workItemId, workItemId),
			inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
			sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
		)}
	)`;
	const changed = sql`${jsonRead(db, items.metadata, ["reviewOwnerDecisionId"])} = ${decisionId}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				disposition: recheck ? "accepted" : "completed",
				completedAt: recheck ? null : at,
				reviewWorkItemId: checkId,
				reviewDueAt: recheck ? reviewDue(at, checks) : null,
				metadata: {
					...item.metadata,
					reviewOwnerDecisionId: decisionId,
					reviewExtraCheckId: checkId,
				},
				updatedAt: at,
				version: item.version + 1,
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, item.version),
					noOpenCheck(db, item),
					noActiveAttempt(item.id),
					heldFix
						? sql`EXISTS (
				SELECT 1 FROM ${items} fix
				WHERE fix.org_id = ${item.orgId} AND fix.id = ${heldFix.id}
				AND fix.version = ${heldFix.version} AND fix.dispatch_state = 'held'
				AND ${noActiveAttempt(heldFix.id)}
			)`
						: undefined,
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			actorId,
			at,
			after: changed,
			event: recheck ? "work.review_queued" : "work.completed",
			payload: {
				ownerDecision: decision.action,
				reason: decision.reason,
				reviewRound: item.reviewRound,
				reviewWorkItemId: checkId,
				deliveryAttemptId: delivery?.id ?? null,
				cancelledFixWorkItemId: heldFix?.id ?? null,
			},
		}),
		...(checkId && delivery
			? [
					createReviewStep(db, item, {
						checks,
						id: checkId,
						step: "check",
						at,
						after: changed,
						excludedSession: sessionOf(delivery),
						excludedLane:
							delivery.executorType === "external_agent"
								? (delivery.executorId ?? undefined)
								: undefined,
						version,
						priorVersion: priorVersion === version ? undefined : priorVersion,
						posted: postedReviewFindings(item),
						evidence: originalEvidence(delivery),
					}),
				]
			: []),
		...(heldFix
			? [
					db
						.update(items)
						.set({
							disposition: "cancelled",
							cancelledAt: at,
							updatedAt: at,
							version: heldFix.version + 1,
							metadata: jsonWrite(
								db,
								items.metadata,
								["reviewOwnerDecisionId"],
								decisionId,
							),
						})
						.where(
							and(
								eq(items.orgId, item.orgId),
								eq(items.id, heldFix.id),
								eq(items.version, heldFix.version),
								sql`EXISTS (SELECT 1 FROM ${items} WHERE ${items.orgId} = ${item.orgId}
					AND ${items.id} = ${item.id} AND ${changed})`,
							),
						),
					reviewEvent(db, {
						item: heldFix,
						actorId,
						at,
						after: changed,
						event: "work.cancelled",
						payload: { reason: decision.reason, sourceWorkItemId: item.id },
					}),
				]
			: []),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed or has an active Attempt or Check",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	if (checkId) announceCommittedWorkItemChange(item.orgId, checkId);
	if (heldFix) announceCommittedWorkItemChange(item.orgId, heldFix.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

/** Offer a fresh observation of a closed delivery, keeping its closeout intact. */
export async function openHistoricalWorkCheck(
	db: DbQueryClient,
	source: WorkItem,
	actorId: string,
	at: string,
	reason?: string,
) {
	const checks = await getRunnerChecks(db, source.orgId);
	const items = coreTable(db, d1WorkItems);
	if (source.disposition !== "completed" && source.disposition !== "cancelled")
		throw new WorkFactoryError(
			"NOT_READY",
			"Historical Checks require closed Work",
		);
	const parent =
		source.reviewOfWorkItemId && source.metadata?.reviewStep === "check"
			? await getScopedWorkItem(db, source.orgId, source.reviewOfWorkItemId)
			: source;
	if (
		parent.disposition !== "completed" ||
		parent.reviewOfWorkItemId ||
		parent.metadata?.reviewStep ||
		!parent.handedInAttemptId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Historical Checks require a completed delivery",
		);

	const delivery = await latestReviewDelivery(db, parent);
	if (!delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The completed delivery Attempt could not be found",
		);

	const id = crypto.randomUUID();
	const [opened] = await db.batch([
		createReviewStep(db, parent, {
			checks,
			id,
			step: "check",
			at,
			after: sql`${items.version} = ${parent.version} AND ${items.disposition} = 'completed'`,
			observe: true,
			version: resultVersionOf(delivery),
			evidence: originalEvidence(delivery),
			excludedSession: sessionOf(delivery),
			posted: postedReviewFindings(parent),
		}).returning({ id: items.id }),
		reviewEvent(db, {
			item: parent,
			actorId,
			event: "work.historical_check_opened",
			at,
			changesItem: false,
			after: sql`EXISTS (SELECT 1 FROM ${items} check_item WHERE check_item.id = ${id} AND check_item.org_id = ${parent.orgId})`,
			payload: {
				checkWorkItemId: id,
				sourceWorkItemId: source.id,
				deliveryAttemptId: delivery.id,
				...(reason ? { reason } : {}),
			},
		}),
	]);
	if (opened.length) {
		announceCommittedWorkItemChange(parent.orgId, parent.id);
		announceCommittedWorkItemChange(parent.orgId, id);
		return getScopedWorkItem(db, parent.orgId, id);
	}

	const [existing] = await db
		.select({ id: items.id })
		.from(items)
		.where(
			and(
				eq(items.orgId, parent.orgId),
				eq(items.parentWorkItemId, parent.id),
				eq(items.reviewOfWorkItemId, parent.id),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
			),
		)
		.limit(1);
	if (existing) return getScopedWorkItem(db, parent.orgId, existing.id);
	throw new WorkFactoryError(
		"NOT_READY",
		"The delivery changed or already has an open Check",
	);
}

export async function sendBackWorkHandIn(
	db: DbQueryClient,
	item: WorkItem,
	params: { reviewerId: string; expectedVersion: number; reason: string },
) {
	const reason = params.reason.trim();
	if (!reason || reason.length > 4000)
		throw new WorkFactoryError(
			"ACCEPTANCE_REQUIRED",
			"Enter a reason to send Work back",
		);
	if (containsCardSecret(reason))
		throw new WorkFactoryError("ACCEPTANCE_REQUIRED", CARD_SECRET_MESSAGE);
	if (
		item.version !== params.expectedVersion ||
		item.disposition !== "accepted" ||
		!item.handedInAt ||
		item.reviewPolicy !== "approval" ||
		item.reviewOfWorkItemId ||
		item.reviewerType !== "user" ||
		item.reviewerId !== params.reviewerId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in is no longer awaiting your review",
		);

	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const at = new Date().toISOString();
	const commentId = crypto.randomUUID();
	const recorded = sql`${jsonRead(db, items.metadata, ["handInFeedback", "commentId"])} = ${commentId}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				handedInAt: null,
				handedInAttemptId: null,
				reviewDueAt: null,
				reviewWorkItemId: null,
				dispatchState: item.executorId ? "ready" : null,
				metadata: {
					...item.metadata,
					handInFeedback: {
						commentId,
						reason,
						attemptId: item.handedInAttemptId,
						at,
					},
				},
				version: item.version + 1,
				updatedAt: at,
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, params.expectedVersion),
					eq(items.disposition, "accepted"),
					isNotNull(items.handedInAt),
					eq(items.reviewPolicy, "approval"),
					eq(items.reviewerType, "user"),
					eq(items.reviewerId, params.reviewerId),
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			reviewedAttemptId: item.handedInAttemptId,
			actorId: params.reviewerId,
			event: "work.hand_in_sent_back",
			at,
			after: recorded,
			payload: { handedInAttemptId: item.handedInAttemptId, commentId, reason },
		}),
		db
			.insert(
				comments,
				"id",
				"orgId",
				"workItemId",
				"authorType",
				"authorId",
				"body",
				"createdAt",
			)
			.select(
				db
					.select({
						id: sql<string>`${commentId}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"user">`'user'`.as("author_type"),
						authorId: sql<string>`${params.reviewerId}`.as("author_id"),
						body: sql<string>`${`Sent back for changes: ${reason}`}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, item.orgId), eq(items.id, item.id), recorded),
					),
			),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in changed before it could be sent back",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

export function blockingWorkItem(item: SQL) {
	return sql`${item}.disposition NOT IN ('completed', 'cancelled')
		AND (${item}.handed_in_at IS NULL OR ${item}.review_policy = 'approval')`;
}

export function workReviewWaitDetail(
	item: WorkItem,
	checkExecutorId?: string,
	/** The open Check's current prerequisite. */
	checkWait?: string,
): string | undefined {
	if (!item.handedInAt || item.disposition !== "accepted") return;
	if (workReviewPolicy(item) === "approval")
		return `Handed in. Waiting on ${item.reviewerId} for approval by ${item.reviewDueAt}.`;
	if (awaitsEscalatedReviewDecision(item))
		return `Handed in. The check after a rethink failed. The accountable owner can run tedix work decide-review ${item.id} close --reason "<reason>" or use recheck in place of close.`;
	if (!item.reviewWorkItemId || !item.reviewDueAt)
		return "Handed in. Waiting for an independent Check to be assigned.";
	if (checkWait && !checkExecutorId)
		return `Handed in. Check ${item.reviewWorkItemId}: ${checkWait}.`;
	return checkExecutorId
		? `Handed in. Waiting on ${checkExecutorId} for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`
		: `Handed in. Waiting on an independent executor for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`;
}

/** A missed review deadline records a comment and preserves the Check's current wait. */
export async function recordOverdueWorkReviews(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	// Each notice is keyed by its specific review deadline.
	const overdue = await db
		.select()
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				sql`${items.reviewDueAt} < ${at}`,
				sql`NOT EXISTS (
					SELECT 1 FROM work_item_comments c
					WHERE c.id = ${items.id} || ':review-overdue:' || ${items.reviewDueAt}
				)`,
			),
		)
		.orderBy(asc(items.reviewDueAt), asc(items.id))
		.limit(100);
	for (const item of overdue) {
		const checkId = item.reviewWorkItemId;
		let check: WorkItem | null = null;
		if (
			checkId &&
			workReviewPolicy(item) === "check" &&
			!awaitsEscalatedReviewDecision(item)
		) {
			try {
				check = await getScopedWorkItem(db, orgId, checkId);
			} catch (error) {
				if (!(
					error instanceof WorkFactoryError && error.code === "NOT_FOUND"
				)) {
					console.warn("[overdue-work-reviews] Check read failed", {
						orgId,
						workItemId: item.id,
						checkId,
						errorName: error instanceof Error ? error.name : typeof error,
					});
					continue;
				}
			}
		}
		let action = "";
		if (
			check?.disposition === "accepted" &&
			check.metadata?.reviewStep === "check"
		) {
			const attempts = coreTable(db, d1WorkAttempts);
			const [active] = await db
				.select({ id: attempts.id })
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, orgId),
						eq(attempts.workItemId, check.id),
						inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
						sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
					),
				)
				.limit(1);
			if (active) continue;
			const parked = await getWorkRunBlockWait(db, orgId, check.id, at);
			action = parked
				? ` The Check ${check.id} is waiting: ${parked}.`
				: check.dispatchState === "held"
					? ` The Check ${check.id} is held.`
					: ` The Check ${check.id} remains available to the dispatcher.`;
		}
		await db
			.insert(comments)
			.values({
				id: `${item.id}:review-overdue:${item.reviewDueAt}`,
				orgId,
				workItemId: item.id,
				authorType: "system",
				body: `Review overdue. ${workReviewWaitDetail(item)}${action}`,
				createdAt: at,
			})
			.onConflictDoNothing();
	}
	return overdue.length;
}
