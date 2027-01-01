import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import {
	awaitsHumanTaskOperator,
	humanHandInStep,
} from "@tedix/api-contract/schemas/work-item-detail";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { getRunnerChecks } from "../runner-policy";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getRecordedWorkItemAttempt } from "./attempt-reads";
import { completeCheckedWork } from "./landed-work-close";
import { getWorkRunBlockWait, workAccountableHuman } from "./run-block-waits";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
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
} from "./review-findings";
import { coveredCommits } from "./published-without-review";
import { workNotBefore } from "./readiness-details";
import { reviewEvent } from "./review-event";
import {
	noOpenCheck,
	createReviewStep,
	reviewProjectStatements,
	latestReviewDelivery,
} from "./review-steps";
import { textOf } from "./review-verification";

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

/** A cloud tedi keeps its identity across runs and cannot check its own delivery. */
export async function cloudCheckProblem(
	db: DbQueryClient,
	item: Pick<
		WorkItem,
		"orgId" | "metadata" | "reviewOfWorkItemId" | "parentWorkItemId"
	>,
	executor: { type: string; id: string },
): Promise<string | undefined> {
	if (executor.type !== "tedi" || item.metadata?.reviewStep !== "check") return;
	const parentId = item.reviewOfWorkItemId ?? item.parentWorkItemId;
	if (!parentId) return;
	const version = item.metadata?.reviewVersion;
	const attemptId =
		typeof version === "string" && version.startsWith("attempt ")
			? version.slice("attempt ".length)
			: undefined;
	const delivery = attemptId
		? await getRecordedWorkItemAttempt(db, {
				orgId: item.orgId,
				workItemId: parentId,
				attemptId,
			})
		: null;
	const parent = delivery
		? undefined
		: await getScopedWorkItem(db, item.orgId, parentId);
	const maker =
		delivery ?? (parent ? await latestReviewDelivery(db, parent) : undefined);
	if (maker?.executorType === "tedi" && maker.executorId === executor.id)
		return "The tedi that handed in the result cannot check it. Choose an independent agent.";
}

export function awaitsEscalatedReviewDecision(item: WorkItem) {
	const policy = workReviewPolicy(item);
	return (
		item.disposition === "accepted" &&
		item.handedInAt &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep &&
		policy === "check" &&
		(reviewOwnerWaitReason(item) ||
			(item.reviewRound > reviewRoundCap(item) &&
				(!item.reviewWorkItemId ||
					item.reviewWorkItemId !== item.metadata?.reviewExtraCheckId)))
	);
}

export function reviewOwnerWaitReason(item: WorkItem) {
	return item.reviewWorkItemId
		? undefined
		: textOf(item.metadata?.reviewOwnerWaitReason, 500);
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
	const items = workItems;
	const attempts = workAttempts;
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
	const changed = sql`${jsonRead(items.metadata, ["reviewOwnerDecisionId"])} = ${decisionId}`;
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
					reviewOwnerWaitReason: null,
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
					...reviewProjectStatements(db, item, at),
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
						answers: heldFix ? coveredCommits(heldFix) : undefined,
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
	const items = workItems;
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
	const [project] = reviewProjectStatements(db, parent, at);
	if (project) await db.batch([project]);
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
				sql`${jsonRead(items.metadata, ["reviewStep"])} = 'check'`,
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
	const operatorHandIn = awaitsHumanTaskOperator(item);
	if (
		item.version !== params.expectedVersion ||
		item.disposition !== "accepted" ||
		!item.handedInAt ||
		item.reviewOfWorkItemId ||
		(!operatorHandIn &&
			(item.reviewPolicy !== "approval" ||
				item.reviewerType !== "user" ||
				item.reviewerId !== params.reviewerId))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in is no longer awaiting your review",
		);

	return reopenHandIn(db, item, {
		actorId: params.reviewerId,
		reason,
		at: new Date().toISOString(),
		fence: operatorHandIn
			? eq(workItems.reviewPolicy, "none")
			: and(
					eq(workItems.reviewPolicy, "approval"),
					eq(workItems.reviewerType, "user"),
					eq(workItems.reviewerId, params.reviewerId),
				),
	});
}

/** Reopen handed-in Work for another run, with the person's reason on it. */
async function reopenHandIn(
	db: DbQueryClient,
	item: WorkItem,
	params: {
		actorId: string;
		reason: string;
		at: string;
		fence: SQL | undefined;
		/** The waiting Check this decision closes. */
		check?: WorkItem;
	},
) {
	const items = workItems;
	const comments = workItemComments;
	const { actorId, reason, at, check } = params;
	const commentId = crypto.randomUUID();
	const recorded = sql`${jsonRead(items.metadata, ["handInFeedback", "commentId"])} = ${commentId}`;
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
					eq(items.version, item.version),
					eq(items.disposition, "accepted"),
					isNotNull(items.handedInAt),
					params.fence,
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			reviewedAttemptId: item.handedInAttemptId,
			actorId,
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
						authorId: sql<string>`${actorId}`.as("author_id"),
						body: sql<string>`${`Sent back for changes: ${reason}`}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, item.orgId), eq(items.id, item.id), recorded),
					),
			),
		...(check
			? [
					db
						.update(items)
						.set({
							disposition: "cancelled",
							cancelledAt: at,
							dispatchState: "held",
							updatedAt: at,
							version: check.version + 1,
						})
						.where(
							and(
								eq(items.orgId, check.orgId),
								eq(items.id, check.id),
								eq(items.version, check.version),
								sql`EXISTS (SELECT 1 FROM ${items} WHERE ${items.orgId} = ${item.orgId}
									AND ${items.id} = ${item.id} AND ${recorded})`,
							),
						),
					reviewEvent(db, {
						item: check,
						actorId,
						at,
						after: sql`${items.disposition} = 'cancelled'`,
						event: "work.cancelled",
						payload: { reason, sourceWorkItemId: item.id },
					}),
				]
			: []),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in changed before it could be sent back",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	if (check) announceCommittedWorkItemChange(check.orgId, check.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

/**
 * The accountable person's answer to a Check only they can unblock: accept the
 * Work without that proof, or send it back for another run. Returns the
 * original Work.
 */
export async function settleWaitingCheck(
	db: DbQueryClient,
	params: {
		orgId: string;
		checkId: string;
		actorId: string;
		action: "accept" | "send_back";
		at: string;
	},
): Promise<WorkItem> {
	const { orgId, actorId, action, at } = params;
	const check = await getScopedWorkItem(db, orgId, params.checkId);
	const block = check.metadata?.runBlock;
	const original =
		check.metadata?.reviewStep === "check" && check.reviewOfWorkItemId
			? await getScopedWorkItem(db, orgId, check.reviewOfWorkItemId)
			: undefined;
	if (
		!original ||
		check.disposition !== "accepted" ||
		original.disposition !== "accepted" ||
		original.reviewWorkItemId !== check.id ||
		!isRecord(block) ||
		block.supplierKind !== "person" ||
		!(await getWorkRunBlockWait(db, orgId, check.id, at))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This Check is no longer waiting for your decision",
		);
	const owner = await workAccountableHuman(db, original);
	if (owner?.id !== actorId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only the Work's accountable person can decide",
		);
	const missing = textOf(block.missing, 1500) ?? "a proof the Check needed";
	if (action === "accept") {
		await completeCheckedWork(
			db,
			original,
			actorId,
			`Accepted without this proof: ${missing}.`,
			at,
		);
		return getScopedWorkItem(db, orgId, original.id);
	}
	return reopenHandIn(db, original, {
		actorId,
		reason: `The Check could not confirm this, and the owner sent the Work back: ${missing}.`,
		at,
		fence: eq(workItems.reviewWorkItemId, check.id),
		check,
	});
}

export function workReviewWaitDetail(
	item: WorkItem,
	reviewExecutorId?: string,
	step?: {
		kind: "Check" | "Fix";
		wait?: string;
		startAt?: string;
		ended?: true;
	},
): string | undefined {
	if (!item.handedInAt || item.disposition !== "accepted") return;
	const humanStep = humanHandInStep(item);
	if (humanStep?.reviewers)
		return `${humanStep.label}: ${humanStep.reviewers}.`;
	if (workReviewPolicy(item) === "approval")
		return `Handed in. Waiting on ${item.reviewerId} for approval by ${item.reviewDueAt}.`;
	if (step?.startAt)
		return `Its ${step.kind} is scheduled to start at ${step.startAt}.`;
	if (awaitsEscalatedReviewDecision(item)) {
		const reason =
			reviewOwnerWaitReason(item) ??
			"Handed in. The check after a rethink failed.";
		return `${reason} The accountable owner can close the Work or request another Check. In the CLI, use tedix work decide-review ${item.id} close --reason "<reason>" or use recheck in place of close.`;
	}
	if (step?.ended)
		return `Its ${step.kind} ended without an answer. Waiting for review to be reassigned or returned to the owner.`;
	if (!item.reviewWorkItemId || !item.reviewDueAt)
		return "Handed in. Waiting for an independent Check to be assigned.";
	if (step?.wait && !reviewExecutorId)
		return `Handed in. ${step.kind} ${item.reviewWorkItemId}: ${step.wait}.`;
	return reviewExecutorId
		? `Handed in. Waiting on ${reviewExecutorId} for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`
		: step?.kind === "Fix"
			? `Handed in. Waiting for Fix ${item.reviewWorkItemId}.`
			: `Handed in. Waiting on an independent executor for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`;
}

/** A missed review deadline records a comment and preserves the Check's current wait. */
export async function recordOverdueWorkReviews(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const items = workItems;
	const comments = workItemComments;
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
		if (check?.disposition === "accepted" && workNotBefore(check, at)) continue;
		let action = "";
		if (
			check?.disposition === "accepted" &&
			check.metadata?.reviewStep === "check"
		) {
			const attempts = workAttempts;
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
