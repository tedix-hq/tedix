import { and, eq, sql, type SQL } from "drizzle-orm";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { workCompletionNeedsCheckNote } from "@tedix/api-contract/schemas/work-item-detail";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkItem,
	workItems as d1WorkItems,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import { WorkFactoryError, getScopedWorkItem } from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { landedAndUnverified } from "./dependency-readiness";
import { workReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { reviewEvent } from "./review-event";
import { settlementVerification } from "./review-verification";

/**
 * Whether an owner can close this Work as landed: its commits are on main
 * (`landedAt`) or its latest landing was never confirmed, no approval
 * waits on a person and no Check is open on it.
 */
async function closableLandedWork(db: DbQueryClient, item: WorkItem) {
	if (item.metadata?.reviewStep === "check") return false;
	if (item.handedInAt && workReviewPolicy(item) === "approval") return false;
	const items = coreTable(db, d1WorkItems);
	if (item.reviewWorkItemId) {
		const [open] = await db
			.select({ id: items.id })
			.from(items)
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.reviewWorkItemId),
					eq(items.disposition, "accepted"),
					sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
				),
			)
			.limit(1);
		if (open) return false;
	}
	if (item.landedAt) return true;
	const [held] = await db
		.select({
			landed:
				sql<unknown>`${landedAndUnverified(db, items.orgId, items.id)}`.as(
					"landed_unverified",
				),
		})
		.from(items)
		.where(and(eq(items.orgId, item.orgId), eq(items.id, item.id)))
		.limit(1);
	return !!held?.landed;
}

/** Owner/admin closeout of landed Work with no Check or approval pending. */
async function closeLandedWork(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	note: string,
	at: string,
): Promise<WorkItem> {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const completionId = crypto.randomUUID();
	const after = sql`${jsonRead(db, items.metadata, ["reviewCompletionId"])} = ${completionId}`;
	const target = and(eq(items.orgId, item.orgId), eq(items.id, item.id));
	const [completed] = await db.batch([
		db
			.update(items)
			.set({
				disposition: "completed",
				completedAt: at,
				dispatchState: "held",
				// An open Fix stays open as its own Work.
				reviewWorkItemId: null,
				reviewDueAt: null,
				metadata: jsonWrite(
					db,
					items.metadata,
					["reviewCompletionId"],
					completionId,
				),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(
				and(
					target,
					eq(items.disposition, "accepted"),
					eq(items.version, item.version),
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			actorId,
			at,
			after,
			changesItem: "matched",
			event: "work.completed",
			payload: {
				reason: note,
				completion: "landed_closeout",
				requestedWorkItemId: item.id,
				...settlementVerification(undefined),
			},
		}),
		db.insert(comments).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					authorType: sql<"user">`'user'`.as("author_type"),
					authorId: sql<string>`${actorId}`.as("author_id"),
					body: sql<string>`${note}`.as("body"),
					createdAt: sql<string>`${at}`.as("created_at"),
				})
				.from(items)
				.where(and(target, after)),
		),
	]);
	if (!completed.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed while completion was evaluated",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

/** Complete a pending Check and its linked delivery as a human decision. */
export async function completeCheckedWork(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	note: string,
	at: string,
): Promise<WorkItem> {
	note = note.trim();
	if (!note)
		throw new WorkFactoryError(
			"INVALID_INPUT",
			"Add a note to complete checked Work",
		);
	if (containsCardSecret(note))
		throw new WorkFactoryError("INVALID_INPUT", CARD_SECRET_MESSAGE);
	if (item.disposition === "completed" && item.metadata?.reviewCompletionId)
		return item;
	if (item.disposition !== "accepted")
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is not waiting for an independent Check",
		);
	if (!workCompletionNeedsCheckNote(item)) {
		// Landed Work no Check or approval waits on, including a landed Fix and
		// Work held by a landed Attempt nothing confirmed, closes with a note.
		if (!(await closableLandedWork(db, item)))
			throw new WorkFactoryError(
				"NOT_READY",
				"Work is not waiting for an independent Check",
			);
		return closeLandedWork(db, item, actorId, note, at);
	}

	const check = item.metadata?.reviewStep === "check";
	const originalId = check
		? (item.reviewOfWorkItemId ?? item.parentWorkItemId)
		: null;
	const original = originalId
		? await getScopedWorkItem(db, item.orgId, originalId)
		: undefined;
	const primary =
		original?.disposition === "accepted" &&
		original.reviewWorkItemId === item.id &&
		workCompletionNeedsCheckNote(original)
			? original
			: item;
	const relatedId = primary.id !== item.id ? item.id : primary.reviewWorkItemId;
	const related = relatedId
		? await getScopedWorkItem(db, item.orgId, relatedId)
		: undefined;
	const step =
		related?.disposition === "accepted" &&
		related.reviewOfWorkItemId === primary.id
			? related
			: undefined;
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const completionId = crypto.randomUUID();
	const after = sql`${jsonRead(db, items.metadata, ["reviewCompletionId"])} = ${completionId}`;
	const inOrg = (target: WorkItem) =>
		and(eq(items.orgId, item.orgId), eq(items.id, target.id));
	const cancelsFix = (target: WorkItem) =>
		target.metadata?.reviewStep === "fix";
	const update = (target: WorkItem, fence: SQL | undefined) =>
		db
			.update(items)
			.set({
				...(cancelsFix(target)
					? { disposition: "cancelled" as const, cancelledAt: at }
					: { disposition: "completed" as const, completedAt: at }),
				dispatchState: "held",
				reviewDueAt: null,
				reviewWorkItemId: null,
				metadata: jsonWrite(
					db,
					items.metadata,
					["reviewCompletionId"],
					completionId,
				),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(and(inOrg(target), eq(items.disposition, "accepted"), fence))
			.returning({ id: items.id });
	const record = (target: WorkItem) =>
		[
			reviewEvent(db, {
				item: target,
				actorId,
				at,
				after,
				changesItem: "matched",
				event: cancelsFix(target) ? "work.cancelled" : "work.completed",
				payload: {
					reason: note,
					completion: "review_override",
					requestedWorkItemId: item.id,
					...settlementVerification(undefined),
				},
			}),
			db.insert(comments).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"user">`'user'`.as("author_type"),
						authorId: sql<string>`${actorId}`.as("author_id"),
						body: sql<string>`${note}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(and(inOrg(target), after)),
			),
		] as const;
	const [completed] = await db.batch([
		update(primary, eq(items.version, primary.version)),
		...record(primary),
		...(step
			? [
					update(
						step,
						sql`EXISTS (
						SELECT 1 FROM ${items} WHERE ${inOrg(primary)} AND ${after}
					)`,
					),
					...record(step),
				]
			: []),
	]);
	if (!completed.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed while completion was evaluated",
		);
	announceCommittedWorkItemChange(item.orgId, primary.id);
	if (step) announceCommittedWorkItemChange(item.orgId, step.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}
