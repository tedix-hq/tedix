import { sql } from "drizzle-orm";
import { workAttemptOutcomes as outcomes } from "../../schema-pg/core";
export function observedCostMicros() {
	const costBasis = sql`${outcomes.metadata} #>> '{costBasis}'`;
	const actual = sql`CASE WHEN jsonb_typeof(${outcomes.metadata} #> '{actualCostMicros}') = 'number' THEN (${outcomes.metadata} #>> '{actualCostMicros}')::numeric END`;
	return sql`CASE WHEN ${costBasis} IN ('metered_rate', 'subscription_share')
		THEN COALESCE(${actual}, ${outcomes.costMicros}, ROUND(${outcomes.estimatedCostUsd} * 1000000)) END`;
}
