import { and, eq, gt, isNotNull, lte, or } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { skillRuns } from "../../schema/cognitive";
import {
	osConnectionDeliveries,
	osConnectionSubscriptions,
} from "../../schema/os-workspaces";

export type ConnectionSubscription =
	typeof osConnectionSubscriptions.$inferSelect;
export type ConnectionDelivery = typeof osConnectionDeliveries.$inferSelect;

export function createConnectionSubscription(
	db: DbQueryClient,
	input: typeof osConnectionSubscriptions.$inferInsert,
) {
	return db
		.insert(coreTable(db, osConnectionSubscriptions))
		.values(input)
		.returning();
}

export async function getConnectionSubscription(db: DbQueryClient, id: string) {
	const table = coreTable(db, osConnectionSubscriptions);
	const [row] = await db.select().from(table).where(eq(table.id, id)).limit(1);
	return row;
}

export function listConnectionPolls(db: DbQueryClient) {
	const table = coreTable(db, osConnectionSubscriptions);
	return db
		.select()
		.from(table)
		.where(and(eq(table.enabled, true), isNotNull(table.pollSkillId)))
		.orderBy(table.pollCheckedAt, table.id)
		.limit(50);
}

export function listConnectionPollResults(
	db: DbQueryClient,
	subscription: ConnectionSubscription,
	environment: "production" | "staging" | "development",
) {
	const table = coreTable(db, skillRuns);
	return db
		.select({
			id: table.id,
			completedAt: table.completedAt,
			result: table.result,
		})
		.from(table)
		.where(
			and(
				eq(table.organizationId, subscription.organizationId),
				eq(table.skillId, subscription.pollSkillId!),
				eq(table.runtimeEnvironment, environment),
				eq(table.status, "completed"),
				or(
					gt(table.completedAt, subscription.pollCursorAt),
					and(
						eq(table.completedAt, subscription.pollCursorAt),
						gt(table.id, subscription.pollCursorId),
					),
				),
			),
		)
		.orderBy(table.completedAt, table.id)
		.limit(10);
}

export function advanceConnectionPoll(
	db: DbQueryClient,
	subscription: ConnectionSubscription,
	checkedAt: string,
	cursor: { completedAt: string; id: string },
) {
	const table = coreTable(db, osConnectionSubscriptions);
	return db
		.update(table)
		.set({
			pollCheckedAt: checkedAt,
			pollCursorAt: cursor.completedAt,
			pollCursorId: cursor.id,
		})
		.where(
			and(
				eq(table.id, subscription.id),
				eq(table.pollCheckedAt, subscription.pollCheckedAt),
				eq(table.pollCursorAt, subscription.pollCursorAt),
				eq(table.pollCursorId, subscription.pollCursorId),
			),
		);
}

export function enqueueConnectionDeliveries(
	db: DbQueryClient,
	rows: (typeof osConnectionDeliveries.$inferInsert)[],
) {
	return db
		.insert(coreTable(db, osConnectionDeliveries))
		.values(rows)
		.onConflictDoNothing();
}

export function listDueConnectionDeliveries(db: DbQueryClient, now: string) {
	const table = coreTable(db, osConnectionDeliveries);
	return db
		.select()
		.from(table)
		.where(lte(table.nextAttemptAt, now))
		.orderBy(table.nextAttemptAt, table.id)
		.limit(25);
}

export async function updateConnectionDelivery(
	db: DbQueryClient,
	expected: ConnectionDelivery,
	next: Pick<ConnectionDelivery, "attempts" | "nextAttemptAt">,
) {
	if (expected.nextAttemptAt === null) return;
	const table = coreTable(db, osConnectionDeliveries);
	const [row] = await db
		.update(table)
		.set({
			...next,
			// Keep the event ID tombstone for dedupe while discarding its payload.
			...(next.nextAttemptAt === null ? { payload: "null" } : {}),
		})
		.where(
			and(
				eq(table.id, expected.id),
				eq(table.attempts, expected.attempts),
				eq(table.nextAttemptAt, expected.nextAttemptAt),
			),
		)
		.returning();
	return row;
}
