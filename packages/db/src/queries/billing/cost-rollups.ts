import { and, asc, eq, gte, lt, lte, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { billingCostRollups as schemaBillingCostRollups } from "../../schema/billing-cost-rollups";
import { tediCallCosts } from "../../schema/tedi-usage";
import { tedis as schemaTedis } from "../../schema/tedis";
import {
	ROLLUP_GRAIN,
	requireDay,
	rollupGrainFields,
	shiftUtcDay,
} from "./cost-rollup-sql";
import { effectiveCallCostsRelation } from "./effective-call-costs";

/** The UTC day after `day`, as `YYYY-MM-DD`. */
export function nextUtcDay(day: string): string {
	return shiftUtcDay(day, 1);
}

/** The UTC day before `day`, as `YYYY-MM-DD`. */
export function previousUtcDay(day: string): string {
	return shiftUtcDay(day, -1);
}

/**
 * Replace one closed UTC day's rollup rows for an organization in a single D1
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
	const postgres = coreStore(db) === "postgres";
	const rollups = coreTable(db, schemaBillingCostRollups);
	const effective = effectiveCallCostsRelation(undefined, db);

	const replace = db.insert(rollups).select(
		db
			.select({
				// Postgres billing_cost_rollups.id has no default; D1 rowids autoincrement.
				...(postgres
					? {
							id: sql<number>`nextval('billing_cost_rollups_id_seq')`.as("id"),
						}
					: {}),
				organizationId: sql<string>`${organizationId}`.as("organization_id"),
				day: sql<string>`${day}`.as("day"),
				...rollupGrainFields(db),
				stale: (postgres ? sql<boolean>`false` : sql<number>`0`).as("stale"),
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
	if (!postgres) {
		await db.batch([remove, replace]);
		return;
	}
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
	const rollups = coreTable(db, schemaBillingCostRollups);
	const tedis = coreTable(db, schemaTedis);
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
 * use it for closed days without a fresh rollup: one grouped query instead
 * of paging every raw row of a busy window, which outran the request budget.
 */
export async function foldCostRollupDays(
	db: DbQueryClient,
	organizationId: string,
	fromDay: string,
	toDay: string,
): Promise<CostRollupResult[]> {
	requireDay(fromDay, "fromDay");
	requireDay(toDay, "toDay");
	const tedis = coreTable(db, schemaTedis);
	// Snapshots are ISO timestamps, so the first ten characters are the UTC day.
	const day = sql<string>`substr(${tediCallCosts.snapshotAt}, 1, 10)`;
	const rows = await db
		.select({
			day: day.as("day"),
			...rollupGrainFields(db),
			tediName: tedis.name,
			tediSlug: tedis.slug,
		})
		.from(effectiveCallCostsRelation(undefined, db))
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
				lt(tediCallCosts.snapshotAt, nextUtcDay(toDay)),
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
	const postgres = coreStore(db) === "postgres";
	const seed = postgres
		? sql`((${today})::date - 1)::text`
		: sql`date(${today}, '-1 day')`;
	const step = postgres ? sql`(day::date - 1)::text` : sql`date(day, '-1 day')`;
	const horizon = postgres
		? sql`((${today})::date - CAST(${lookbackDays} AS int))::text`
		: sql`date(${today}, ${`-${lookbackDays} days`})`;
	const dayEnd = postgres
		? sql`(days.day::date + 1)::text`
		: sql`date(days.day, '+1 day')`;
	const staleEq = postgres ? sql`false` : sql`0`;
	const orgAlias = postgres ? sql`"organizationId"` : sql`organizationId`;
	// Raw: the day series is a recursive CTE, which Drizzle builders cannot express.
	return db.all<{ organizationId: string; day: string }>(sql`
		WITH RECURSIVE days(day) AS (
			SELECT ${seed}
			UNION ALL SELECT ${step} FROM days
			WHERE day > ${horizon}
		)
		SELECT o.id AS ${orgAlias}, days.day AS day
		FROM organizations o CROSS JOIN days
		WHERE EXISTS (
			SELECT 1 FROM tedi_call_costs c
			WHERE c.org_id = o.id AND c.snapshot_at >= days.day
				AND c.snapshot_at < ${dayEnd}
		)
		AND NOT EXISTS (
			SELECT 1 FROM billing_cost_rollups r
			WHERE r.organization_id = o.id AND r.day = days.day AND r.stale = ${staleEq}
		)
		ORDER BY days.day DESC, o.id
		LIMIT ${boundedLimit}`);
}
