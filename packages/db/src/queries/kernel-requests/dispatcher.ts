import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";

/** How far back the tick looks for dispatcher settlements not yet tracked. */
export const DISPATCHER_ATTEMPT_CAPTURE_LOOKBACK_MS = 6 * 3_600_000;

/**
 * Lane-serve settlements stamp `dispatchVersion`; each terminal one enters the
 * tracker once. `since` bounds the scan on `idx_work_attempt_expiry` (a settled
 * Attempt keeps its last lease expiry).
 */
function uncapturedDispatcherAttempts(db: DbQueryClient, since: string) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return and(
		inArray(workAttempts.runtimeState, ["finished", "failed", "expired"]),
		gte(workAttempts.expiresAt, since),
		sql`${jsonRead(db, workAttempts.metadata, ["dispatchVersion"])} IS NOT NULL`,
		sql`NOT EXISTS (SELECT 1 FROM kernel_requests r WHERE r.organization_id = ${workAttempts.orgId} AND r.owner_user_id = ${workAttempts.executorId} AND r.source_kind = 'work_attempt' AND r.source_id = ${workAttempts.id})`,
	);
}

export async function listUncapturedDispatcherAttempts(
	db: DbQueryClient,
	p: {
		organizationId: string;
		since: string;
		limit: number;
		workItemIds?: string[];
	},
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	if (p.workItemIds && p.workItemIds.length > 50)
		throw new Error("Dispatcher verification cohort is limited to 50 Work IDs");
	return db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, p.organizationId),
				p.workItemIds
					? // bound-params: cohort length is checked at this query boundary, maximum 50.
						inArray(workAttempts.workItemId, p.workItemIds)
					: undefined,
				uncapturedDispatcherAttempts(db, p.since),
			),
		)
		.orderBy(asc(workAttempts.expiresAt), asc(workAttempts.id))
		.limit(Math.min(20, Math.max(1, p.limit)));
}

/**
 * Internal maintenance tick: tenants with dispatcher settlements not yet
 * tracked whose active policy pack opts into delivery verification. Tenants
 * that never capture must not fill the bounded page and starve those that do.
 */
export async function listDispatcherAttemptCaptureOrganizations(
	db: DbQueryClient,
	since: string,
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return db
		.select({ organizationId: workAttempts.orgId })
		.from(workAttempts)
		.where(
			and(
				uncapturedDispatcherAttempts(db, since),
				sql`(SELECT ${jsonRead(db, sql`p.definition`, ["kernelRequestCoordinator", "enabled"], "boolean")} = ${coreStore(db) === "postgres" ? sql`true` : sql`1`}
					AND ${jsonType(db, sql`p.definition`, ["kernelRequestCoordinator", "workAttemptDelivery"])} = 'object'
					FROM policy_packs p
					WHERE p.organization_id = ${workAttempts.orgId} AND p.status = 'active'
					ORDER BY p.version DESC LIMIT 1) = ${coreStore(db) === "postgres" ? sql`true` : sql`1`}`,
			),
		)
		.groupBy(workAttempts.orgId)
		.orderBy(asc(workAttempts.orgId))
		.limit(5);
}
