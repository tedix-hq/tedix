import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	max,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import {
	coordinatorSessionLive,
	planHoldCandidates,
	releasePlanHolds,
} from "./lane-plan-hold-helpers";

/** A plan hold with no reason and no activity for this long releases itself. */
const REASONLESS_PLAN_HOLD_MS = 24 * 3_600_000;

/**
 * A reasonless plan hold whose coordinator session has not heartbeated for
 * this long, and that nobody has edited for this long, releases itself.
 */
const COORDINATOR_HEARTBEAT_MS = 24 * 3_600_000;

export async function releaseReasonlessPlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const events = alias(coreTable(db, d1WorkEvents), "e");
	const comments = alias(coreTable(db, d1WorkItemComments), "c");
	const attempts = alias(coreTable(db, d1WorkAttempts), "a");
	const interactions = alias(coreTable(db, d1WorkInteractions), "i");
	const cutoff = new Date(
		Date.parse(now) - REASONLESS_PLAN_HOLD_MS,
	).toISOString();
	const held = and(
		planHoldCandidates(db),
		sql`coalesce(${items.updatedAt}, ${items.createdAt}) <= ${cutoff}`,
		notExists(
			db
				.select({ one: sql`1` })
				.from(events)
				.where(
					and(
						eq(events.orgId, items.orgId),
						eq(events.workItemId, items.id),
						gt(events.occurredAt, cutoff),
					),
				),
		),
		notExists(
			db
				.select({ one: sql`1` })
				.from(comments)
				.where(
					and(
						eq(comments.orgId, items.orgId),
						eq(comments.workItemId, items.id),
						gt(comments.createdAt, cutoff),
					),
				),
		),
		notExists(
			db
				.select({ one: sql`1` })
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, items.orgId),
						eq(attempts.workItemId, items.id),
						or(isNull(attempts.outcome), gt(attempts.finishedAt, cutoff)),
					),
				),
		),
		notExists(
			db
				.select({ one: sql`1` })
				.from(interactions)
				.where(
					and(
						eq(interactions.orgId, items.orgId),
						eq(interactions.workItemId, items.id),
						eq(interactions.status, "open").inlineParams(),
					),
				),
		),
		// A live coordinator's hold is its own to release.
		sql`NOT ${coordinatorSessionLive(db, cutoff)}`,
	);
	return releasePlanHolds(db, now, limit, held, () => ({
		body: "Released a dispatch-plan hold that had no reason and no activity for 24 hours. The Work can be started again.",
	}));
}

export async function releaseOrphanedPlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = alias(coreTable(db, d1WorkAttempts), "a");
	const cutoff = new Date(
		Date.parse(now) - COORDINATOR_HEARTBEAT_MS,
	).toISOString();
	const session = jsonRead(db, items.metadata, ["agentSession"]);
	const held = and(
		planHoldCandidates(db),
		sql`${session} IS NOT NULL AND ${jsonRead(db, items.metadata, ["agentHarness"])} IS NOT NULL`,
		sql`coalesce(${items.updatedAt}, ${items.createdAt}) <= ${cutoff}`,
		notExists(
			db
				.select({ one: sql`1` })
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, items.orgId),
						eq(attempts.workItemId, items.id),
						isNull(attempts.outcome),
					),
				),
		),
		sql`NOT ${coordinatorSessionLive(db, cutoff)}`,
	);
	return releasePlanHolds(db, now, limit, held, (row) => ({
		body: `Released a dispatch-plan hold: its coordinator session ${row.coordinator ?? "(unknown)"} has ended or has not reported for 24 hours. The Work can be started again.`,
		coordinator: row.coordinator,
	}));
}

export async function releaseFailedResultHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const prior = alias(attempts, "prior");
	const latest = alias(attempts, "latest");
	const latestAttemptNumber = db
		.select({ number: max(latest.attemptNumber) })
		.from(latest)
		.where(and(eq(latest.orgId, items.orgId), eq(latest.workItemId, items.id)));
	const held = and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(items.executorType, "external_agent"),
		sql`${items.handedInAt} IS NULL`,
		sql`${jsonRead(db, items.metadata, ["laneDispatch", "reason"])} =
			'An earlier run already recorded a result for this version of the task, so no agent starts it again.'`,
		// Match the exact legacy note to the latest canonical Attempt.
		exists(
			db
				.select({ one: sql`1` })
				.from(prior)
				.where(
					and(
						eq(prior.orgId, items.orgId),
						eq(prior.workItemId, items.id),
						inArray(prior.outcome, ["failed", "rejected"]).inlineParams(),
						eq(prior.attemptNumber, latestAttemptNumber),
						sql`${jsonRead(db, prior.metadata, ["dispatchVersion"], "number")} = ${items.version} - 1`,
						sql`${jsonRead(db, items.metadata, ["laneDispatch", "note"])} =
				('Admission held: Attempt ' || ${prior.id} || ' already recorded a ' || ${prior.outcome} ||
				 ' result for Work revision ' || (${items.version} - 1) || '. A new Work revision is dispatched again.')`,
					),
				),
		),
	);
	return releasePlanHolds(
		db,
		now,
		limit,
		held,
		() => ({
			body: "Released the earlier-result hold because the Attempt failed or was rejected. The normal retry limit still applies.",
		}),
		{ carryRetryHistory: true },
	);
}
