import { sql, type SQL } from "drizzle-orm";
import {
	providerModelRateVersions,
	workAttemptOutcomes as outcomes,
} from "../../schema-pg/core";

const recovered = sql`${outcomes.metadata} -> 'recoveredRunnerMetrics'`;
const metrics = sql`coalesce(${recovered}, ${outcomes.metadata})`;
export const costBasis = sql`${metrics} ->> 'costBasis'`;

/**
 * T3 turns can span requests. Before pricing v2 checked request boundaries,
 * only base rates were safe across splits. Check the original rate versions,
 * never today's rates. Settlement could copy one estimate into both committed
 * and actual micros, so filter the entire price without changing the record.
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

// An expiry sweep commits the budget before recordExpiredAttemptCost adds
// its estimate. That earlier spend is independent of the later rate choice.
function withExpirySpend(cost: SQL) {
	return sql`CASE WHEN ${outcomes.outcome} = 'expired'
		AND (${outcomes.metadata} -> 'expiryEstimate' = 'true'::jsonb
			OR (${outcomes.metadata} -> 'costTypeSegments' IS NOT NULL
				AND ${outcomes.metadata} -> 'harness' IS NULL
				AND ${outcomes.metadata} -> 'pricingVersion' IS NULL))
		AND ${outcomes.costMicros} IS NOT NULL AND ${recovered} IS NULL
		AND ${costBasis} = 'metered_rate'
		THEN ${outcomes.costMicros} ELSE ${cost} END`;
}

export function reportedOutcomeCostMicros() {
	return withExpirySpend(
		checkedOutcomeCost(sql`COALESCE(
		CASE WHEN ${recovered} IS NULL THEN ${outcomes.costMicros} END,
		${outcomes.estimatedCostUsd} * 1000000)`),
	);
}

/** The five costs a report reads per run, either saved on the outcome row or worked out from its metadata. */
export type OutcomeCosts = {
	reportedMicros: SQL;
	observedMicros: SQL;
	expectedUsd: SQL;
	basis: SQL;
	providerKey: SQL;
};

export function calculatedOutcomeCosts(): OutcomeCosts {
	return {
		reportedMicros: reportedOutcomeCostMicros(),
		observedMicros: observedCostMicros(),
		expectedUsd: sql`CASE WHEN jsonb_typeof(${outcomes.metadata} #> '{expectedCostUsd}') = 'number' THEN (${outcomes.metadata} #>> '{expectedCostUsd}')::numeric END`,
		basis: costBasis,
		providerKey: sql`${outcomes.metadata} #>> '{routing,providerKey}'`,
	};
}

/** Kept by the work_attempt_outcomes_costs trigger when a run settles or its price is corrected. */
export const savedOutcomeCosts: OutcomeCosts = {
	reportedMicros: sql`${outcomes.reportedCostMicros}`,
	observedMicros: sql`${outcomes.observedCostMicros}`,
	expectedUsd: sql`${outcomes.expectedCostUsd}`,
	basis: sql`${outcomes.costBasis}`,
	providerKey: sql`${outcomes.providerKey}`,
};

export function observedCostMicros() {
	const actual = sql`CASE WHEN jsonb_typeof(${metrics} #> '{actualCostMicros}') = 'number' THEN (${metrics} #>> '{actualCostMicros}')::numeric END`;
	return withExpirySpend(
		checkedOutcomeCost(sql`CASE WHEN ${costBasis} IN ('metered_rate', 'subscription_share')
		THEN COALESCE(${actual}, CASE WHEN ${recovered} IS NULL THEN ${outcomes.costMicros} END, ROUND(${outcomes.estimatedCostUsd} * 1000000)) END`),
	);
}
