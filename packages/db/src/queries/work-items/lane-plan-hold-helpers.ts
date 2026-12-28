import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { organizations } from "../../schema-pg/tables/access";
import { externalAgentSessions } from "../../schema-pg/tables/external-agents";
import {
	workAgentSessions,
	workEvents,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, asc, eq, exists, gt, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";

export function planHoldCandidates(db: DbQueryClient) {
	const items = workItems;
	const reason = jsonRead(items.metadata, ["laneDispatch", "reason"]);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.dispatchState, "held"),
		eq(items.executorType, "external_agent"),
		sql`${items.riskLevel} IN ('low', 'medium')`,
		sql`${items.handedInAt} IS NULL AND ${items.reviewWorkItemId} IS NULL`,
		sql`coalesce(trim(${reason}), '') = ''`,
	);
}

/**
 * The session that planned the Work is the one the platform stamped on it
 * (`metadata.agentSession`, with its `agentHarness`). It is live while its
 * Agent-Session record or its status-board report shows it active within the
 * bound; a session that ended reports nothing live. Both reads use a unique
 * key index.
 */
export function coordinatorSessionLive(db: DbQueryClient, cutoff: string) {
	const items = workItems;
	const session = jsonRead(items.metadata, ["agentSession"]);
	const harness = jsonRead(items.metadata, ["agentHarness"]);
	const agent = alias(externalAgentSessions, "x");
	const board = alias(workAgentSessions, "b");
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

export async function releasePlanHolds(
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
	const items = workItems;
	const events = workEvents;
	const comments = workItemComments;
	const carryRetryHistory = options?.carryRetryHistory;
	const rows = await db
		.select({
			orgId: items.orgId,
			id: items.id,
			version: items.version,
			metadata: items.metadata,
			coordinator: jsonRead(items.metadata, ["agentSession"]).as(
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
							sql<string>`${jsonParameter({ reason: body, workItemVersion: row.version, ...(coordinator ? { coordinatorSession: coordinator } : {}) })}`.as(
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
