import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/pg-sql";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema-pg/tables/work";

export const BOUNDED_RECOVERY_PATH = "bounded-recovery";

type RecoveryProposalScope = {
	orgId: string;
	projectId: string;
	lessonId: string;
};

function recoveryProposalScope(scope: RecoveryProposalScope) {
	return and(
		eq(workItems.orgId, scope.orgId),
		eq(workItems.projectId, scope.projectId),
		eq(jsonRead(workItems.metadata, ["lessonId"]), scope.lessonId),
		eq(
			jsonRead(workItems.metadata, ["reportedActor", "dispatchPath"]),
			BOUNDED_RECOVERY_PATH,
		),
		sql`${workItems.sourceIntentId} LIKE 'lesson-delivery-gap:%'`,
	);
}

/** The oldest open proposal wins; the last closed one anchors the next proposal. */
export async function findRecoveryProposal(
	db: DbQueryClient,
	scope: RecoveryProposalScope,
) {
	const open = inArray(workItems.disposition, ["proposed", "accepted"]);
	const [row] = await db
		.select({ id: workItems.id, open: sql<boolean>`${open}`.as("open") })
		.from(workItems)
		.where(recoveryProposalScope(scope))
		.orderBy(
			sql`${open} DESC`,
			sql`CASE WHEN ${open} THEN ${workItems.createdAt} END ASC`,
			sql`${workItems.createdAt} DESC`,
			workItems.id,
		)
		.limit(1);
	return row;
}

/** Fill vacant stewardship without replacing a person's assignment or accepting Work. */
export async function stewardRecoveryProposal(
	db: DbQueryClient,
	scope: RecoveryProposalScope & { id: string; stewardId: string },
) {
	const [changed] = await db
		.update(workItems)
		.set({ stewardType: "tedi", stewardId: scope.stewardId })
		.where(
			and(
				recoveryProposalScope(scope),
				eq(workItems.id, scope.id),
				inArray(workItems.disposition, ["proposed", "accepted"]),
				isNull(workItems.stewardId),
				isNull(workItems.accountableOwnerId),
			),
		)
		.returning({ id: workItems.id });
	if (changed) announceCommittedWorkItemChange(scope.orgId, changed.id);
}
