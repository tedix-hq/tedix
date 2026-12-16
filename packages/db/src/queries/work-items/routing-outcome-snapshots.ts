import { and, eq, isNull, lt, max, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import {
	type RoutingOutcomeSummary,
	routingOutcomeSnapshots as d1RoutingOutcomeSnapshots,
} from "../../schema/routing-mode";
import { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../../schema/work-items";

type SnapshotKey = { orgId: string; scopeKey: string };

/** The stored summary for one filter, and the latest settled Attempt's finish. */
export async function readRoutingOutcomeSnapshot(
	db: DbQueryClient,
	params: SnapshotKey & { budgetMs?: number },
) {
	const snapshots = coreTable(db, d1RoutingOutcomeSnapshots);
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const [rows, latest] = await Promise.all([
		withinStatementBudget(
			db,
			db
				.select({
					summary: snapshots.summary,
					sourceFinishedAt: snapshots.sourceFinishedAt,
					computedAt: snapshots.computedAt,
					refreshingUntil: snapshots.refreshingUntil,
				})
				.from(snapshots)
				.where(
					and(
						eq(snapshots.organizationId, params.orgId),
						eq(snapshots.scopeKey, params.scopeKey),
					),
				)
				.limit(1),
			params.budgetMs,
		),
		withinStatementBudget(
			db,
			db
				.select({ finishedAt: max(outcomes.finishedAt).as("latest_finished") })
				.from(outcomes)
				.where(eq(outcomes.orgId, params.orgId)),
			params.budgetMs,
		),
	]);
	return {
		snapshot: rows[0] ?? null,
		latestFinishedAt: latest[0]?.finishedAt ?? null,
	};
}

/** Takes the refresh lease unless another refresh holds it; false when held. */
export async function claimRoutingOutcomeSnapshotRefresh(
	db: DbQueryClient,
	params: SnapshotKey & { now: string; leaseUntil: string },
): Promise<boolean> {
	const snapshots = coreTable(db, d1RoutingOutcomeSnapshots);
	const rows = await db
		.insert(snapshots)
		.values({
			organizationId: params.orgId,
			scopeKey: params.scopeKey,
			refreshingUntil: params.leaseUntil,
		})
		.onConflictDoUpdate({
			target: [snapshots.organizationId, snapshots.scopeKey],
			set: { refreshingUntil: sql`excluded.refreshing_until` },
			setWhere: or(
				isNull(snapshots.refreshingUntil),
				lt(snapshots.refreshingUntil, params.now),
			),
		})
		.returning({ scopeKey: snapshots.scopeKey });
	return rows.length === 1;
}

/** Stores a refreshed summary unless a newer one is already stored. */
export async function saveRoutingOutcomeSnapshot(
	db: DbQueryClient,
	params: SnapshotKey & {
		summary: RoutingOutcomeSummary[];
		sourceFinishedAt: string | null;
		computedAt: string;
	},
): Promise<void> {
	const snapshots = coreTable(db, d1RoutingOutcomeSnapshots);
	await db
		.update(snapshots)
		.set({
			summary: params.summary,
			sourceFinishedAt: params.sourceFinishedAt,
			computedAt: params.computedAt,
			refreshingUntil: null,
		})
		.where(
			and(
				eq(snapshots.organizationId, params.orgId),
				eq(snapshots.scopeKey, params.scopeKey),
				or(
					isNull(snapshots.computedAt),
					lt(snapshots.computedAt, params.computedAt),
				),
			),
		);
}
