import { and, eq, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	jsonParameter,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttemptMessages } from "../../schema/work-attempt-activity";
import { workAttempts } from "../../schema/work-attempts";
import { workItemComments, workItems } from "../../schema/work-items";

export function childReportStatements(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		settledVersion: number;
		winner?: SQL;
		outcome: string;
		summary?: string;
		now: string;
	},
) {
	const storeWorkItems = coreTable(db, workItems);
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkItemComments = coreTable(db, workItemComments);
	const storeWorkAttemptMessages = coreTable(db, workAttemptMessages);
	const body = `Child Work ${p.workItemId}: ${p.outcome}. ${p.summary ?? "No summary supplied."}`;
	const winner = and(
		eq(storeWorkItems.orgId, p.orgId),
		eq(storeWorkItems.id, p.workItemId),
		eq(storeWorkAttempts.id, p.attemptId),
		eq(storeWorkAttempts.version, p.settledVersion),
		p.winner,
		sql`${jsonType(db, storeWorkItems.metadata, ["childDelegation", "parentAttemptId"])}='string'`,
	);
	return [
		db
			.insert(storeWorkItemComments)
			.select(
				db
					.select({
						id: sql<string>`${`child-report:${p.attemptId}`}`.as("id"),
						orgId: storeWorkItems.orgId,
						workItemId: sql<string>`${storeWorkItems.parentWorkItemId}`.as(
							"work_item_id",
						),
						authorType: sql<"system">`'system'`.as("author_type"),
						authorId: sql<string>`'child-work'`.as("author_id"),
						body: sql<string>`${body}`.as("body"),
						metadata: jsonParameter(db, {
							childWorkItemId: p.workItemId,
							childAttemptId: p.attemptId,
						}).as("metadata"),
						createdAt: sql<string>`${p.now}`.as("created_at"),
					})
					.from(storeWorkItems)
					.innerJoin(
						storeWorkAttempts,
						and(
							eq(storeWorkAttempts.orgId, storeWorkItems.orgId),
							eq(storeWorkAttempts.workItemId, storeWorkItems.id),
						),
					)
					.where(winner),
			)
			.onConflictDoNothing(),
		db
			.insert(storeWorkAttemptMessages)
			.select(
				db
					.select({
						id: sql<string>`${`child-report:${p.attemptId}`}`.as("id"),
						orgId: storeWorkItems.orgId,
						workItemId: sql<string>`${storeWorkItems.parentWorkItemId}`.as(
							"work_item_id",
						),
						attemptId: jsonRead(db, storeWorkItems.metadata, [
							"childDelegation",
							"parentAttemptId",
						]).as("attempt_id"),
						kind: sql<"follow_up">`'follow_up'`.as("kind"),
						body: sql<string>`${body}`.as("body"),
						senderType: storeWorkAttempts.executorType,
						senderId: storeWorkAttempts.executorId,
						interrupt: booleanValue(db, false).as("interrupt"),
						createdAt: sql<string>`${p.now}`.as("created_at"),
					})
					.from(storeWorkItems)
					.innerJoin(
						storeWorkAttempts,
						and(
							eq(storeWorkAttempts.orgId, storeWorkItems.orgId),
							eq(storeWorkAttempts.workItemId, storeWorkItems.id),
						),
					)
					.where(winner),
			)
			.onConflictDoNothing()
			.returning({ workItemId: storeWorkAttemptMessages.workItemId }),
	] as const;
}
