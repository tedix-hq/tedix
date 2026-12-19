import { sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../../schema/work-attempts";

export function observedCostMicros(
	db: DbQueryClient,
	outcomes: typeof d1WorkAttemptOutcomes,
) {
	const costBasis = jsonRead(db, outcomes.metadata, ["costBasis"]);
	const actual = jsonRead(
		db,
		outcomes.metadata,
		["actualCostMicros"],
		"number",
	);
	return sql`CASE WHEN ${costBasis} IN ('metered_rate', 'subscription_share')
		THEN COALESCE(${actual}, ${outcomes.costMicros}, ROUND(${outcomes.estimatedCostUsd} * 1000000)) END`;
}
