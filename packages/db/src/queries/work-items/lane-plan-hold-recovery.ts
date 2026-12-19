import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	and,
	asc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	max,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { externalAgentSessions as d1ExternalAgentSessions } from "../../schema/external-agent-identity";
import { organizations as d1Organizations } from "../../schema/organizations";
import { workAgentSessions as d1WorkAgentSessions } from "../../schema/work-agent-sessions";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";

/** A plan hold with no reason and no activity for this long releases itself. */
const REASONLESS_PLAN_HOLD_MS = 24 * 3_600_000;

/**
 * A reasonless plan hold whose coordinator session has not heartbeated for
 * this long, and that nobody has edited for this long, releases itself.
 */
const COORDINATOR_HEARTBEAT_MS = 24 * 3_600_000;

function planHoldCandidates(db: DbQueryClient) {
	const items = coreTable(db, d1WorkItems);
	const reason = jsonRead(db, items.metadata, ["laneDispatch", "reason"]);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(items.executorType, "external_agent"),
		sql`${items.riskLevel} IN ('low', 'medium')`,
		sql`${items.handedInAt} IS NULL AND ${items.reviewWorkItemId} IS NULL`,
		sql`coalesce(trim(${reason}), '') = ''`,
	);
}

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

/**
 * The session that planned the Work is the one the platform stamped on it
 * (`metadata.agentSession`, with its `agentHarness`). It is live while its
 * Agent-Session record or its status-board report shows it active within the
 * bound; a session that ended reports nothing live. Both reads use a unique
 * key index.
 */
function coordinatorSessionLive(db: DbQueryClient, cutoff: string) {
	const items = coreTable(db, d1WorkItems);
	const session = jsonRead(db, items.metadata, ["agentSession"]);
	const harness = jsonRead(db, items.metadata, ["agentHarness"]);
	const agent = alias(coreTable(db, d1ExternalAgentSessions), "x");
	const board = alias(coreTable(db, d1WorkAgentSessions), "b");
	return sql`(${exists(
		db
			.select({ one: sql`1` })
			.from(agent)
			.where(
				and(
					eq(agent.organizationId, items.orgId),
					eq(agent.harness, harness),
					eq(agent.externalSessionKey, session),
					eq(agent.status, "active").inlineParams(),
					gt(agent.lastSeenAt, cutoff),
				),
			),
	)} OR ${exists(
		db
			.select({ one: sql`1` })
			.from(board)
			.where(
				and(
					eq(board.organizationId, items.orgId),
					eq(board.harness, harness),
					or(
						eq(board.sessionKey, session),
						eq(
							board.sessionKey,
							sql`substr(${session}, length(${harness}) + 2)`,
						),
					),
					ne(board.state, "ended").inlineParams(),
					gt(board.lastEventAt, cutoff),
				),
			),
	)})`;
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

async function releasePlanHolds(
	db: DbQueryClient,
	now: string,
	limit: number,
	held: ReturnType<typeof and>,
	describe: (row: { coordinator: string | null }) => {
		body: string;
		coordinator?: string | null;
	},
	options?: { carryRetryHistory: true },
) {
	const items = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	const comments = coreTable(db, d1WorkItemComments);
	const organizations = coreTable(db, d1Organizations);
	const carryRetryHistory = options?.carryRetryHistory;
	const rows = await db
		.select({
			orgId: items.orgId,
			id: items.id,
			version: items.version,
			metadata: items.metadata,
			coordinator: jsonRead(db, items.metadata, ["agentSession"]).as(
				"plan_coordinator",
			),
		})
		.from(items)
		.where(
			and(
				held,
				carryRetryHistory
					? // bound-params: SQL subquery. Organization IDs add no bound parameters.
						inArray(
							items.orgId,
							db.select({ id: organizations.id }).from(organizations),
						)
					: undefined,
			),
		)
		// Seek the lane index for each organization instead of walking all Work IDs.
		.orderBy(
			...(carryRetryHistory
				? [
						asc(items.orgId),
						asc(items.executorId),
						asc(items.createdAt),
						asc(items.id),
					]
				: [asc(items.updatedAt), asc(items.id)]),
		)
		.limit(limit);
	let done = 0;
	for (const row of rows) {
		const { body, coordinator } = describe({
			coordinator: row.coordinator as string | null,
		});
		// Keep what the owner pinned; the coordinator's note and score go.
		const plan = isRecord(row.metadata?.laneDispatch)
			? row.metadata.laneDispatch
			: {};
		const kept = Object.fromEntries(
			["repository", "executor", "model"]
				.filter((key) => plan[key] !== undefined && plan[key] !== null)
				.map((key) => [key, plan[key]]),
		);
		const clearedPlan = jsonWrite(
			db,
			items.metadata,
			["laneDispatch"],
			Object.keys(kept).length ? kept : null,
		);
		const [released] = await db.batch([
			db
				.update(items)
				.set({
					dispatchState: "ready",
					// The legacy hold bumped the Work version without changing the task.
					metadata: carryRetryHistory
						? jsonWrite(
								db,
								clearedPlan,
								["retryHoldReleasedAtVersion"],
								row.version,
							)
						: clearedPlan,
					updatedAt: now,
				})
				.where(
					and(
						held,
						eq(items.orgId, row.orgId),
						eq(items.id, row.id),
						eq(items.version, row.version),
					),
				)
				.returning({ id: items.id }),
			db.insert(events).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						attemptId: sql<null>`NULL`.as("attempt_id"),
						eventType: sql<string>`'lane.plan_hold_released'`.as("event_type"),
						actorType: sql<string>`'system'`.as("actor_type"),
						actorId: sql<string>`'tedix'`.as("actor_id"),
						payload:
							sql<string>`${jsonParameter(db, { reason: body, workItemVersion: row.version, ...(coordinator ? { coordinatorSession: coordinator } : {}) })}`.as(
								"payload",
							),
						occurredAt: sql<string>`${now}`.as("occurred_at"),
					})
					.from(items)
					.where(
						and(
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							eq(items.dispatchState, "ready"),
							eq(items.updatedAt, now),
						),
					),
			),
			db.insert(comments).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<string>`'system'`.as("author_type"),
						authorId: sql<string>`'lane-dispatch'`.as("author_id"),
						body: sql<string>`${body}`.as("body"),
						metadata: sql<Record<string, never>>`'{}'`.as("metadata"),
						createdAt: sql<string>`${now}`.as("created_at"),
					})
					.from(items)
					.where(
						and(
							eq(items.orgId, row.orgId),
							eq(items.id, row.id),
							eq(items.dispatchState, "ready"),
							eq(items.updatedAt, now),
						),
					),
			),
		]);
		if (released.length) {
			done++;
			noteWorkItemChange(row.orgId, row.id);
		}
	}
	return done;
}
