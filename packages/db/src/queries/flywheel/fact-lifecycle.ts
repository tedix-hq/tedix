import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts } from "../../schema-pg/tables/memory";

export interface FactTierRow {
	tier: string;
	cnt: number;
	avgConf: number;
}

export interface ConfidenceHistogramRow {
	bucket: string;
	cnt: number;
}

function activeFactScope(orgId: string, tediId?: string) {
	return and(
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.archivedAt),
		isNull(memoryFacts.validTo),
		tediId
			? or(eq(memoryFacts.tediId, tediId), isNull(memoryFacts.tediId))
			: undefined,
	);
}

const TIER_ORDER = [
	"probation",
	"active_low",
	"active_mid",
	"active_high",
	"gold",
];

/** The read behind both charts; the production plan report runs it too. */
export function buildFactLifecycleRead(
	db: DbQueryClient,
	orgId: string,
	tediId?: string,
) {
	const tier = sql<string>`CASE
		WHEN ${memoryFacts.status} = 'probation' THEN 'probation'
		WHEN ${memoryFacts.confidence} >= 0.85 AND ${memoryFacts.accessCount} > 5 THEN 'gold'
		WHEN ${memoryFacts.confidence} >= 0.7 THEN 'active_high'
		WHEN ${memoryFacts.confidence} >= 0.5 THEN 'active_mid'
		ELSE 'active_low'
	END`.as("tier");
	const bucket = sql<string>`CASE
		WHEN ${memoryFacts.confidence} < 0.1 THEN '0-10%'
		WHEN ${memoryFacts.confidence} < 0.2 THEN '10-20%'
		WHEN ${memoryFacts.confidence} < 0.3 THEN '20-30%'
		WHEN ${memoryFacts.confidence} < 0.4 THEN '30-40%'
		WHEN ${memoryFacts.confidence} < 0.5 THEN '40-50%'
		WHEN ${memoryFacts.confidence} < 0.6 THEN '50-60%'
		WHEN ${memoryFacts.confidence} < 0.7 THEN '60-70%'
		WHEN ${memoryFacts.confidence} < 0.8 THEN '70-80%'
		WHEN ${memoryFacts.confidence} < 0.9 THEN '80-90%'
		ELSE '90-100%'
	END`.as("bucket");
	return db
		.select({
			tier,
			bucket,
			cnt: sql<number>`count(*)`.mapWith(Number).as("cnt"),
			confidenceSum: sql<number>`sum(${memoryFacts.confidence})`
				.mapWith(Number)
				.as("confidence_sum"),
		})
		.from(memoryFacts)
		.where(activeFactScope(orgId, tediId))
		.groupBy(tier, bucket);
}

/**
 * How active facts spread over tiers (probation, active_low, active_mid,
 * active_high, gold) and over 10% confidence buckets. One read of the facts
 * answers both: an organization can hold hundreds of thousands.
 */
export async function getFactLifecycle(
	db: DbClient,
	orgId: string,
	tediId?: string,
): Promise<{ tiers: FactTierRow[]; histogram: ConfidenceHistogramRow[] }> {
	const rows = await buildFactLifecycleRead(db, orgId, tediId);

	const tiers = new Map<string, { cnt: number; sum: number }>();
	const buckets = new Map<string, number>();
	for (const row of rows) {
		const known = tiers.get(row.tier) ?? { cnt: 0, sum: 0 };
		tiers.set(row.tier, {
			cnt: known.cnt + row.cnt,
			sum: known.sum + row.confidenceSum,
		});
		buckets.set(row.bucket, (buckets.get(row.bucket) ?? 0) + row.cnt);
	}
	return {
		tiers: TIER_ORDER.flatMap((name) => {
			const found = tiers.get(name);
			return found
				? [{ tier: name, cnt: found.cnt, avgConf: found.sum / found.cnt }]
				: [];
		}),
		histogram: [...buckets]
			.map(([name, cnt]) => ({ bucket: name, cnt }))
			.sort((a, b) => Number.parseInt(a.bucket) - Number.parseInt(b.bucket)),
	};
}
