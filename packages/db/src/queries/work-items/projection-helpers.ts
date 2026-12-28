import { jsonRead } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { and, eq, lt, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkFactoryProjectionCursor,
	WorkRecoverySignal,
} from "./projections";

export function pageLimit(limit?: number): number {
	return Math.min(Math.max(1, Math.trunc(limit ?? 50)), 100);
}

export function beforeCursor(
	at: Parameters<typeof eq>[0],
	id: Parameters<typeof eq>[0],
	cursor?: WorkFactoryProjectionCursor,
): SQL | undefined {
	if (!cursor) return undefined;
	return or(lt(at, cursor.at), and(eq(at, cursor.at), lt(id, cursor.id)));
}

export function itemSummarySelection(db: DbQueryClient) {
	return {
		id: sql`${workItems.id}`.mapWith(workItems.id).as("factory_item_id"),
		title: sql`${workItems.title}`
			.mapWith(workItems.title)
			.as("factory_item_title"),
		disposition: sql`${workItems.disposition}`
			.mapWith(workItems.disposition)
			.as("factory_item_disposition"),
		workKind: sql`${workItems.workKind}`
			.mapWith(workItems.workKind)
			.as("factory_item_work_kind"),
		riskLevel: sql`${workItems.riskLevel}`
			.mapWith(workItems.riskLevel)
			.as("factory_item_risk_level"),
		priority: sql`${workItems.priority}`
			.mapWith(workItems.priority)
			.as("factory_item_priority"),
		projectId: sql`${workItems.projectId}`
			.mapWith(workItems.projectId)
			.as("factory_item_project_id"),
		accountableOwnerType: sql`${workItems.accountableOwnerType}`
			.mapWith(workItems.accountableOwnerType)
			.as("factory_item_accountable_owner_type"),
		accountableOwnerId: sql`${workItems.accountableOwnerId}`
			.mapWith(workItems.accountableOwnerId)
			.as("factory_item_accountable_owner_id"),
	};
}

/** A runner's hold: a held dispatch state that carries its reason. */
export function dispatchHoldReason(db: DbQueryClient) {
	return sql<
		string | null
	>`CASE WHEN ${workItems.dispatchState} = 'held' THEN ${jsonRead(workItems.metadata, ["laneDispatch", "reason"])} END`;
}

export function recoveryPredicate(
	db: DbQueryClient,
	signal: WorkRecoverySignal | undefined,
	now: string,
	latest: { runtimeState: SQLWrapper; expiresAt: SQLWrapper },
	blockingCount: SQLWrapper,
) {
	const predicates: Record<WorkRecoverySignal, SQL> = {
		dependencies_blocked: sql`COALESCE(${blockingCount}, 0) > 0`,
		latest_attempt_failed: sql`${latest.runtimeState} = 'failed'`,
		latest_attempt_expired: sql`${latest.runtimeState} = 'expired'`,
		attempt_lease_elapsed: sql`${latest.runtimeState} IN ('queued', 'running', 'waiting', 'retrying') AND ${latest.expiresAt} IS NOT NULL AND ${latest.expiresAt} <= ${now}`,
		dispatch_held: sql`${dispatchHoldReason(db)} IS NOT NULL`,
	};
	return signal
		? predicates[signal]
		: sql`(${sql.join(Object.values(predicates), sql` OR `)})`;
}
