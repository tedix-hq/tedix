import { and, asc, eq, gte, lt, lte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import {
	billingCostRollups as rollups,
	billingProviderCostEvidenceVersions as evidence,
} from "../../schema-pg/tables/billing";
import { tediCallCosts, tedis } from "../../schema-pg/tables/tedis";
import {
	ROLLUP_GRAIN,
	requireDay,
	rollupGrainFields,
	shiftUtcDay,
} from "./cost-rollup-sql";
import { effectiveCallCostsRelation } from "./effective-call-costs";
import {
	type CallRange,
	type MovedCall,
	readMovedCalls,
} from "./moved-call-costs";

/** The UTC day after `day`, as `YYYY-MM-DD`. */
export function nextUtcDay(day: string): string {
	return shiftUtcDay(day, 1);
}

/** The UTC day before `day`, as `YYYY-MM-DD`. */
export function previousUtcDay(day: string): string {
	return shiftUtcDay(day, -1);
}

/**
 * Replace one closed UTC day's rollup rows for an organization in a single
 * batch (delete, then insert-select from the effective call-cost relation).
 * Today and later days are refused: they are still receiving rows.
 */
export async function rebuildCostRollupDay(
	db: DbQueryClient,
	organizationId: string,
	day: string,
	options: { now?: Date } = {},
): Promise<void> {
	requireDay(day, "day");
	const now = options.now ?? new Date();
	const today = now.toISOString().slice(0, 10);
	if (day >= today) throw new Error(`Cost rollup day ${day} is not closed`);
	const nextDay = nextUtcDay(day);
	const computedAt = now.toISOString();
	const effective = effectiveCallCostsRelation();

	const replace = db.insert(rollups).select(
		db
			.select({
				id: sql<number>`nextval('billing_cost_rollups_id_seq')`.as("id"),
				organizationId: sql<string>`${organizationId}`.as("organization_id"),
				day: sql<string>`${day}`.as("day"),
				...rollupGrainFields(),
				stale: sql<boolean>`false`.as("stale"),
				computedAt: sql<string>`${computedAt}`.as("computed_at"),
			})
			.from(effective)
			.where(
				and(
					eq(tediCallCosts.orgId, organizationId),
					gte(tediCallCosts.snapshotAt, day),
					lt(tediCallCosts.snapshotAt, nextDay),
				),
			)
			.groupBy(...ROLLUP_GRAIN),
	);
	const remove = db
		.delete(rollups)
		.where(
			and(eq(rollups.organizationId, organizationId), eq(rollups.day, day)),
		);
	// The sequence is not owned by the column, so copying D1 rows with their ids
	// left it behind them and every rebuild hit the primary key. Raise it only
	// while it is behind: an unconditional setval to a value read earlier could
	// move it back under ids an overlapping rebuild had just taken.
	await db.batch([
		remove,
		db.run(
			sql`SELECT setval('billing_cost_rollups_id_seq', top.id) FROM (SELECT COALESCE(MAX(id), 0) AS id FROM billing_cost_rollups) top WHERE top.id >= (SELECT last_value FROM billing_cost_rollups_id_seq)`,
		),
		replace,
	]);
}

/** Fresh rollup rows for an inclusive UTC day range, with current tedi labels. */
export async function listCostRollups(
	db: DbQueryClient,
	organizationId: string,
	fromDay: string,
	toDay: string,
) {
	requireDay(fromDay, "fromDay");
	requireDay(toDay, "toDay");
	return db
		.select({
			day: rollups.day,
			tediId: rollups.tediId,
			tediName: tedis.name,
			tediSlug: tedis.slug,
			sessionType: rollups.sessionType,
			source: rollups.source,
			model: rollups.model,
			provider: rollups.provider,
			providerResource: rollups.providerResource,
			providerBaseUrl: rollups.providerBaseUrl,
			deployment: rollups.deployment,
			costBasis: rollups.costBasis,
			success: rollups.success,
			inputTokens: rollups.inputTokens,
			outputTokens: rollups.outputTokens,
			cacheReadTokens: rollups.cacheReadTokens,
			cacheWriteTokens: rollups.cacheWriteTokens,
			totalTokens: rollups.totalTokens,
			estimatedCostUsd: rollups.estimatedCostUsd,
			callCount: rollups.callCount,
			pricedCallCount: rollups.pricedCallCount,
			unpricedTokens: rollups.unpricedTokens,
			reviewedCallCount: rollups.reviewedCallCount,
			reviewedTokens: rollups.reviewedTokens,
			reviewedCostMicros: rollups.reviewedCostMicros,
			retiredCallCount: rollups.retiredCallCount,
			latestSnapshotAt: rollups.latestSnapshotAt,
			latestCallId: rollups.latestCallId,
		})
		.from(rollups)
		.leftJoin(
			tedis,
			and(
				eq(rollups.tediId, tedis.id),
				eq(rollups.organizationId, tedis.organizationId),
			),
		)
		.where(
			and(
				eq(rollups.organizationId, organizationId),
				gte(rollups.day, fromDay),
				lte(rollups.day, toDay),
				eq(rollups.stale, false),
			),
		)
		.orderBy(asc(rollups.day), asc(rollups.id));
}

export type CostRollupResult = Awaited<
	ReturnType<typeof listCostRollups>
>[number];

/**
 * Rollup-shaped rows folded at read time from raw calls for an inclusive UTC
 * day range, with the same grain and counters as a rebuilt day. Usage reads
 * use it for closed days without a fresh rollup: grouped queries instead of
 * paging every raw row of a busy window, which outran the request budget.
 * Calls that retention moved out of Postgres are folded too, so one grain can
 * return several rows for a day; callers add them up.
 */
export async function foldCostRollupDays(
	db: DbQueryClient,
	organizationId: string,
	fromDay: string,
	toDay: string,
): Promise<CostRollupResult[]> {
	requireDay(fromDay, "fromDay");
	requireDay(toDay, "toDay");
	const range = { organizationId, fromDay, endDay: nextUtcDay(toDay) };
	const moved: CostRollupResult[] = [];
	const [stored] = await Promise.all([
		foldCalls(db, range),
		readMovedCalls(db, range, async (calls) => {
			moved.push(...(await foldCalls(db, range, calls)));
		}),
	]);
	return [...stored, ...moved];
}

/**
 * Fold the calls Postgres holds, or a page of `moved` ones. A moved call that
 * Postgres still answers for, as its own row or as the retained snapshot of a
 * reviewed cost, is left to the fold of stored calls.
 */
async function foldCalls(
	db: DbQueryClient,
	{ organizationId, fromDay, endDay }: CallRange,
	moved?: MovedCall[],
): Promise<CostRollupResult[]> {
	// Snapshots are ISO timestamps, so the first ten characters are the UTC day.
	const day = sql<string>`substr(${tediCallCosts.snapshotAt}, 1, 10)`;
	const storedCall = alias(tediCallCosts, "stored_call");
	const rows = await db
		.select({
			day: day.as("day"),
			...rollupGrainFields(),
			tediName: tedis.name,
			tediSlug: tedis.slug,
		})
		.from(effectiveCallCostsRelation(moved))
		.leftJoin(
			tedis,
			and(
				eq(tediCallCosts.tediId, tedis.id),
				eq(tediCallCosts.orgId, tedis.organizationId),
			),
		)
		.where(
			and(
				eq(tediCallCosts.orgId, organizationId),
				gte(tediCallCosts.snapshotAt, fromDay),
				lt(tediCallCosts.snapshotAt, endDay),
				...(moved
					? [
							notExists(
								db
									.select({ id: storedCall.id })
									.from(storedCall)
									.where(eq(storedCall.id, tediCallCosts.id)),
							),
							notExists(
								db
									.select({ id: evidence.id })
									.from(evidence)
									.where(
										and(
											eq(evidence.originalOrgId, organizationId),
											eq(evidence.sourceCallId, tediCallCosts.id),
										),
									),
							),
						]
					: []),
			),
		)
		.groupBy(day, ...ROLLUP_GRAIN, tedis.name, tedis.slug);
	// Postgres returns bigint sums as numeric strings; stored rollups are numbers.
	return rows.map((row) => ({
		...row,
		inputTokens: Number(row.inputTokens),
		outputTokens: Number(row.outputTokens),
		cacheReadTokens: Number(row.cacheReadTokens),
		cacheWriteTokens: Number(row.cacheWriteTokens),
		totalTokens: Number(row.totalTokens),
		estimatedCostUsd: Number(row.estimatedCostUsd),
		callCount: Number(row.callCount),
		pricedCallCount: Number(row.pricedCallCount),
		unpricedTokens: Number(row.unpricedTokens),
		reviewedCallCount: Number(row.reviewedCallCount),
		reviewedTokens: Number(row.reviewedTokens),
		reviewedCostMicros: Number(row.reviewedCostMicros),
		retiredCallCount: Number(row.retiredCallCount),
	}));
}

/**
 * Closed organization-days in the lookback that have raw calls but no fresh
 * rollup, newest first. Each probe is one bounded index range read, so the
 * scan costs organizations x days, not raw rows.
 */
export async function listCostRollupDaysToBuild(
	db: DbQueryClient,
	limit: number,
	options: { now?: Date; lookbackDays?: number } = {},
): Promise<Array<{ organizationId: string; day: string }>> {
	const today = (options.now ?? new Date()).toISOString().slice(0, 10);
	const lookbackDays = Math.max(1, Math.floor(options.lookbackDays ?? 35));
	const boundedLimit = Math.max(0, Math.floor(limit));
	if (boundedLimit === 0) return [];
	return db.all<{ organizationId: string; day: string }>(sql`
		WITH days(day) AS (
			SELECT (${today}::date - n)::text FROM generate_series(1, ${lookbackDays}::int) AS series(n)
		)
		SELECT o.id AS "organizationId", days.day AS day
		FROM organizations o CROSS JOIN days
		WHERE EXISTS (
			SELECT 1 FROM tedi_call_costs c
			WHERE c.org_id = o.id AND c.snapshot_at >= days.day
				AND c.snapshot_at < (days.day::date + 1)::text
		)
		AND NOT EXISTS (
			SELECT 1 FROM billing_cost_rollups r
			WHERE r.organization_id = o.id AND r.day = days.day AND NOT r.stale
		)
		ORDER BY days.day DESC, o.id
		LIMIT ${boundedLimit}`);
}
