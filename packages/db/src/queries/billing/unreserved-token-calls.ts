import { count, countDistinct, desc, eq, max, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	DECLARED_FREE_ADMISSIONS,
	WALLET_CUTOVER_DAY,
	unreservedCallScope,
	type UnreservedCallAdmission,
	type UnreservedTokenCallGroup,
	type UnreservedTokenCallOrganization,
	type UnreservedTokenCallWindow,
} from "./unreserved-token-call-scope";

export {
	DECLARED_FREE_ADMISSIONS,
	WALLET_CUTOVER_DAY,
	type UnreservedCallAdmission,
	type UnreservedTokenCallGroup,
	type UnreservedTokenCallOrganization,
	type UnreservedTokenCallWindow,
};

/** Totals over the window: every call, split into declared free and unexplained. */
export async function readUnreservedTokenCallTotals(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
): Promise<{
	calls: number;
	declaredFreeCalls: number;
	undeclaredCalls: number;
	organizations: number;
	newestSnapshotAt: string | null;
	newestUndeclaredSnapshotAt: string | null;
}> {
	const { calls, executions, declaredFree, where, from } = unreservedCallScope(
		db,
		window,
	);
	const [row] = await db
		.select({
			calls: count(calls.id).as("calls"),
			declaredFreeCalls:
				sql<number>`COALESCE(SUM(CASE WHEN ${declaredFree} THEN 1 ELSE 0 END), 0)`
					.mapWith(Number)
					.as("declared_free_calls"),
			organizations: countDistinct(calls.orgId).as("organizations"),
			newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
			newestUndeclaredSnapshotAt: sql<
				string | null
			>`MAX(CASE WHEN ${declaredFree} THEN NULL ELSE ${calls.snapshotAt} END)`.as(
				"newest_undeclared_snapshot_at",
			),
		})
		.from(from)
		.leftJoin(executions, eq(executions.id, calls.executionId))
		.where(where);
	const total = Number(row?.calls ?? 0);
	const free = Number(row?.declaredFreeCalls ?? 0);
	return {
		calls: total,
		declaredFreeCalls: free,
		undeclaredCalls: total - free,
		organizations: Number(row?.organizations ?? 0),
		newestSnapshotAt: row?.newestSnapshotAt ?? null,
		newestUndeclaredSnapshotAt: row?.newestUndeclaredSnapshotAt ?? null,
	};
}

/**
 * Unreserved successful token calls grouped by the path that wrote them:
 * source, session type, provider and admission, largest first. Reads by
 * ingestion time so a late row with an old source timestamp still counts.
 */
export async function listUnreservedTokenCallGroups(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
	options: { limit: number },
): Promise<{ groups: UnreservedTokenCallGroup[]; totalGroups: number }> {
	const { calls, executions, admission, where, from } = unreservedCallScope(
		db,
		window,
	);
	const rows = await db
		.select({
			// Wrapped: the D1 index hint hides the table from column selection.
			source: sql<string>`${calls.source}`.as("source"),
			sessionType: sql<string>`${calls.sessionType}`.as("session_type"),
			provider: sql<string | null>`${calls.provider}`.as("provider"),
			admission: admission.as("admission"),
			calls: count(calls.id).as("calls"),
			organizations: countDistinct(calls.orgId).as("organizations"),
			tokens: sql<number>`COALESCE(SUM(${calls.totalTokens}), 0)`
				.mapWith(Number)
				.as("tokens"),
			newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
			totalGroups: sql<number>`COUNT(*) OVER ()`
				.mapWith(Number)
				.as("total_groups"),
		})
		.from(from)
		.leftJoin(executions, eq(executions.id, calls.executionId))
		.where(where)
		.groupBy(calls.source, calls.sessionType, calls.provider, admission)
		.orderBy(
			desc(count(calls.id)),
			calls.source,
			calls.sessionType,
			calls.provider,
			admission,
		)
		.limit(options.limit);
	return {
		totalGroups: Number(rows[0]?.totalGroups ?? 0),
		groups: rows.map((row) => ({
			source: row.source,
			sessionType: row.sessionType,
			provider: row.provider,
			admission: row.admission,
			declaredFree: DECLARED_FREE_ADMISSIONS.includes(row.admission),
			calls: Number(row.calls),
			organizations: Number(row.organizations),
			tokens: Number(row.tokens),
			newestSnapshotAt: row.newestSnapshotAt ?? null,
		})),
	};
}

/** The same calls per organization, most unexplained calls first. */
export async function listUnreservedTokenCallOrganizations(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
	options: { limit: number },
): Promise<{
	organizations: UnreservedTokenCallOrganization[];
	totalOrganizations: number;
}> {
	const { calls, executions, declaredFree, where, from } = unreservedCallScope(
		db,
		window,
	);
	const free = sql<number>`SUM(CASE WHEN ${declaredFree} THEN 1 ELSE 0 END)`;
	const undeclared = sql<number>`SUM(CASE WHEN ${declaredFree} THEN 0 ELSE 1 END)`;
	const rows = await db
		.select({
			organizationId: sql<string>`${calls.orgId}`.as("organization_id"),
			declaredFreeCalls: free.mapWith(Number).as("declared_free_calls"),
			undeclaredCalls: undeclared.mapWith(Number).as("undeclared_calls"),
			newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
			totalOrganizations: sql<number>`COUNT(*) OVER ()`
				.mapWith(Number)
				.as("total_organizations"),
		})
		.from(from)
		.leftJoin(executions, eq(executions.id, calls.executionId))
		.where(where)
		.groupBy(calls.orgId)
		.orderBy(desc(undeclared), desc(free), calls.orgId)
		.limit(options.limit);
	return {
		totalOrganizations: Number(rows[0]?.totalOrganizations ?? 0),
		organizations: rows.map((row) => ({
			organizationId: row.organizationId ?? "",
			declaredFreeCalls: Number(row.declaredFreeCalls ?? 0),
			undeclaredCalls: Number(row.undeclaredCalls ?? 0),
			newestSnapshotAt: row.newestSnapshotAt ?? null,
		})),
	};
}
