import { and, eq, gt, isNotNull, lte, or } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	osConnectionDeliveries,
	osConnectionSubscriptions,
} from "../../schema-pg/tables/os-apps";
import { skillRuns } from "../../schema-pg/tables/skills";

export type ConnectionSubscription =
	typeof osConnectionSubscriptions.$inferSelect;
export type ConnectionDelivery = typeof osConnectionDeliveries.$inferSelect;

export async function getConnectionSubscription(db: DbQueryClient, id: string) {
	const [row] = await db
		.select()
		.from(osConnectionSubscriptions)
		.where(eq(osConnectionSubscriptions.id, id))
		.limit(1);
	return row;
}

export function listConnectionPolls(db: DbQueryClient) {
	return db
		.select()
		.from(osConnectionSubscriptions)
		.where(
			and(
				eq(osConnectionSubscriptions.enabled, true),
				isNotNull(osConnectionSubscriptions.pollSkillId),
			),
		)
		.orderBy(
			osConnectionSubscriptions.pollCheckedAt,
			osConnectionSubscriptions.id,
		)
		.limit(50);
}

export function listConnectionPollResults(
	db: DbQueryClient,
	subscription: ConnectionSubscription,
	environment: "production" | "staging" | "development",
) {
	return db
		.select({
			id: skillRuns.id,
			completedAt: skillRuns.completedAt,
			result: skillRuns.result,
		})
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.organizationId, subscription.organizationId),
				eq(skillRuns.skillId, subscription.pollSkillId!),
				eq(skillRuns.runtimeEnvironment, environment),
				eq(skillRuns.status, "completed"),
				or(
					gt(skillRuns.completedAt, subscription.pollCursorAt),
					and(
						eq(skillRuns.completedAt, subscription.pollCursorAt),
						gt(skillRuns.id, subscription.pollCursorId),
					),
				),
			),
		)
		.orderBy(skillRuns.completedAt, skillRuns.id)
		.limit(10);
}

export function advanceConnectionPoll(
	db: DbQueryClient,
	subscription: ConnectionSubscription,
	checkedAt: string,
	cursor: { completedAt: string; id: string },
) {
	return db
		.update(osConnectionSubscriptions)
		.set({
			pollCheckedAt: checkedAt,
			pollCursorAt: cursor.completedAt,
			pollCursorId: cursor.id,
		})
		.where(
			and(
				eq(osConnectionSubscriptions.id, subscription.id),
				eq(osConnectionSubscriptions.pollCheckedAt, subscription.pollCheckedAt),
				eq(osConnectionSubscriptions.pollCursorAt, subscription.pollCursorAt),
				eq(osConnectionSubscriptions.pollCursorId, subscription.pollCursorId),
			),
		);
}

export function enqueueConnectionDeliveries(
	db: DbQueryClient,
	rows: (typeof osConnectionDeliveries.$inferInsert)[],
) {
	return db.insert(osConnectionDeliveries).values(rows).onConflictDoNothing();
}

export function listDueConnectionDeliveries(db: DbQueryClient, now: string) {
	return db
		.select()
		.from(osConnectionDeliveries)
		.where(lte(osConnectionDeliveries.nextAttemptAt, now))
		.orderBy(osConnectionDeliveries.nextAttemptAt, osConnectionDeliveries.id)
		.limit(25);
}

export async function updateConnectionDelivery(
	db: DbQueryClient,
	expected: ConnectionDelivery,
	next: Pick<ConnectionDelivery, "attempts" | "nextAttemptAt">,
) {
	if (expected.nextAttemptAt === null) return;
	const [row] = await db
		.update(osConnectionDeliveries)
		.set({
			...next,
			// Keep the event ID tombstone for dedupe while discarding its payload.
			...(next.nextAttemptAt === null ? { payload: "null" } : {}),
		})
		.where(
			and(
				eq(osConnectionDeliveries.id, expected.id),
				eq(osConnectionDeliveries.attempts, expected.attempts),
				eq(osConnectionDeliveries.nextAttemptAt, expected.nextAttemptAt),
			),
		)
		.returning();
	return row;
}
