import { workEvents, workItems } from "../../schema-pg/tables/work";
import { and, eq, exists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import type { WorkItem } from "../../schema/work-items";
import {
	rootAttemptBudgetAvailable,
	rootRunLimitReached,
	rootRunShortfall,
	type RunLimitUsage,
	workDelegationAncestors,
} from "./child-delegation-tree";
import { getScopedWorkItem } from "./factory-state";
import { WorkControlError } from "./factory-validation";
import { LANE_ATTEMPT_GRANTED } from "./lane-verdict-hold-grants";

/** Admission and readiness give this same reason. */
export function sharedRunLimitReason(
	workItemId: string,
	rootWorkItemId: string,
	{ used, limit }: RunLimitUsage,
) {
	const counted =
		workItemId === rootWorkItemId
			? "this Work and its child Work"
			: `Work ${rootWorkItemId} and its child Work, including this one,`;
	return `Shared run limit reached: ${counted} used ${used} of ${limit} runs. The owner can allow one more run with tedix work attempt-grant ${workItemId}.`;
}

/**
 * The reached shared limit of the tree this Work belongs to. `ownHasRoom` lets a
 * caller that read it with the Work row skip the count for Work that is its own root.
 */
export async function readSharedRunLimit(
	db: DbQueryClient,
	ancestors: readonly WorkItem[],
	ownHasRoom: boolean,
	now: string,
): Promise<(RunLimitUsage & { detail: string }) | null> {
	const item = ancestors[0]!;
	const root = ancestors.at(-1)!;
	if (root.id === item.id && ownHasRoom) return null;
	const [row] = await db
		.select({
			reached: rootRunLimitReached(db, root.orgId, root.id, now).as(
				"run_limit_reached",
			),
		})
		.from(sql`(SELECT 1) AS run_limit`);
	const reached = row?.reached;
	return reached
		? {
				used: reached.used,
				limit: reached.limit,
				detail: sharedRunLimitReason(item.id, root.id, reached),
			}
		: null;
}

/** The same limit for readiness, which must not fail on invalid ancestry. */
export async function readinessSharedRunLimit(
	db: DbQueryClient,
	item: WorkItem,
	hasDelegatedWork: boolean,
	now: string,
) {
	if (item.disposition !== "accepted") return null;
	try {
		const ancestors = await workDelegationAncestors(db, item);
		return await readSharedRunLimit(db, ancestors, !hasDelegatedWork, now);
	} catch (error) {
		if (!(error instanceof WorkControlError)) throw error;
		return null;
	}
}

/**
 * Raise a reached shared run limit so that exactly one more run can start. The limit belongs to the root, so
 * the event is recorded there and names the Work it was granted for.
 */
export async function grantSharedRun(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		userId: string;
		expectedWorkItemVersion: number;
		requireAccountableOwner: boolean;
		reason: string;
		now: string;
	},
) {
	const item = await getScopedWorkItem(db, p.orgId, p.workItemId);
	const root = (await workDelegationAncestors(db, item)).at(-1)!;
	const rootItem = alias(workItems, "root_item");
	const owned = (work: typeof workItems | typeof rootItem) =>
		p.requireAccountableOwner
			? and(
					eq(work.accountableOwnerType, "user"),
					eq(work.accountableOwnerId, p.userId),
				)
			: undefined;
	noteWorkItemChange(p.orgId, p.workItemId);
	if (root.id !== p.workItemId) noteWorkItemChange(p.orgId, root.id);
	const [grant] = await db
		.insert(workEvents)
		.select(
			db
				.select({
					// Numbering grants of one root deduplicates concurrent ones.
					id: sql<string>`'shared-run-grant:' || ${root.id}::text || ':' || (SELECT COUNT(*) FROM work_events AS prior_grant WHERE prior_grant.org_id = ${p.orgId} AND prior_grant.work_item_id = ${root.id} AND prior_grant.event_type = ${LANE_ATTEMPT_GRANTED})`.as(
						"id",
					),
					orgId: workItems.orgId,
					workItemId: sql<string>`${root.id}`.as("work_item_id"),
					eventType: sql<string>`${LANE_ATTEMPT_GRANTED}`.as("event_type"),
					actorType: sql<"user">`'user'`.as("actor_type"),
					actorId: sql<string>`${p.userId}`.as("actor_id"),
					payload:
						sql<string>`jsonb_build_object('reason', ${p.reason}::text, 'grantedForWorkItemId', ${workItems.id}, 'sharedRuns', ${rootRunShortfall(db, p.orgId, root.id, p.now)})`.as(
							"payload",
						),
					occurredAt: sql<string>`${p.now}`.as("occurred_at"),
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.id, p.workItemId),
						eq(workItems.version, p.expectedWorkItemVersion),
						eq(workItems.disposition, "accepted"),
						owned(workItems),
						exists(
							db
								.select({ one: sql`1` })
								.from(rootItem)
								.where(
									and(
										eq(rootItem.orgId, p.orgId),
										eq(rootItem.id, root.id),
										owned(rootItem),
									),
								),
						),
						sql`NOT ${rootAttemptBudgetAvailable(db, p.orgId, root.id, p.now)}`,
					),
				),
		)
		.onConflictDoNothing({ target: workEvents.id })
		.returning({
			id: workEvents.id,
			attemptId: workEvents.attemptId,
			occurredAt: workEvents.occurredAt,
		});
	if (!grant)
		throw new WorkControlError(
			"CONFLICT",
			"The shared run limit does not hold this Work revision, or you do not own the parent Work that shares it. Refresh this Work Item before allowing another run.",
		);
	return { ...grant, workItemId: p.workItemId, reason: p.reason };
}
