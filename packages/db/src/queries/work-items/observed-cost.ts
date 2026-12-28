import { sql, type SQL } from "drizzle-orm";
import { providerModelRateVersions } from "../../schema-pg/tables/routing";
import { workAttemptOutcomes as outcomes } from "../../schema-pg/tables/work";

const recovered = sql`${outcomes.metadata} -> 'recoveredRunnerMetrics'`;
const metrics = sql`coalesce(${recovered}, ${outcomes.metadata})`;
const costBasis = sql`${metrics} ->> 'costBasis'`;

/**
 * T3 turns can span requests. Before pricing v2 checked request boundaries,
 * only base rates were safe across splits. Check the original rate versions,
 * never today's rates. Settlement could copy one estimate into both committed
 * and actual micros, so filter the entire price without changing the record.
 *
 * work_attempt_outcome_costs() applies the same rule to the costs it saves on
 * the outcome row; change both together. Read those saved columns for what a
 * run cost, and use this only for another amount from the same receipt.
 */
export function checkedOutcomeCost(amount: SQL) {
	const versions = sql`${metrics} -> 'rateVersionIds'`;
	return sql`CASE
		WHEN ${costBasis} = 'unknown' THEN NULL
		WHEN (${outcomes.tool} = 't3' OR ${metrics} ->> 'harness' = 't3')
			AND (${costBasis}) IS DISTINCT FROM 'subscription_share'
			AND (${metrics} -> 'pricingVersion') IS DISTINCT FROM '2'::jsonb
			AND (${outcomes.estimatedCostUsd} IS NOT NULL OR ${outcomes.tokensIn} > 0
				OR ${metrics} ->> 'actualCostMicros' IS NOT NULL OR ${metrics} ->> 'usage' IS NOT NULL)
		THEN CASE WHEN jsonb_typeof(${versions}) = 'array' THEN
			CASE WHEN (SELECT bool_and(coalesce(rate.input_token_min = 0, false))
				FROM jsonb_array_elements_text(${versions}) AS receipt(version_id)
				LEFT JOIN ${providerModelRateVersions} AS rate ON rate.id = receipt.version_id)
			THEN ${amount} END END
		ELSE ${amount} END`;
}
