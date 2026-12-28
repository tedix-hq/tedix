import { reviewedProviderCostSummary } from "@tedix/api-contract/schemas/cost-provenance";
import { sql } from "drizzle-orm";
import type { tediCallCosts } from "../schema-pg/tables/tedis";
import {
	effectiveCostKnown,
	effectiveCostUsd,
	reviewedCostMicros,
	sourceRetiredProjection,
} from "./billing/effective-call-costs";

export function callCostAggregates(
	totalTokens: typeof tediCallCosts.totalTokens,
) {
	return {
		reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
		reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${totalTokens} ELSE 0 END), 0)`,
		reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
		sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
		knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
		pricedRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END), 0)`,
		unpricedRowCount: sql<number>`COALESCE(SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END), 0)`,
		unpricedTokens: sql<number>`COALESCE(SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${totalTokens} ELSE 0 END), 0)`,
	};
}

type CallCostAggregateRow = Record<
	keyof ReturnType<typeof callCostAggregates>,
	number | null
>;

export function summarizeCallCostAggregates(
	row: CallCostAggregateRow | undefined,
) {
	const knownSubtotalUsd = Number(row?.knownSubtotalUsd ?? 0);
	const pricedRowCount = Number(row?.pricedRowCount ?? 0);
	const unpricedRowCount = Number(row?.unpricedRowCount ?? 0);
	const summary = reviewedProviderCostSummary({
		knownSubtotalUsd,
		reviewedEstimateRowCount: Number(row?.reviewedEstimateRowCount ?? 0),
		reviewedEstimateTokens: Number(row?.reviewedEstimateTokens ?? 0),
		reviewedEstimateMicros: Number(row?.reviewedEstimateMicros ?? 0),
		sourceRetiredRowCount: Number(row?.sourceRetiredRowCount ?? 0),
		pricedRowCount,
		unpricedRowCount,
		unpricedTokens: Number(row?.unpricedTokens ?? 0),
	});

	return {
		summary,
		cost:
			pricedRowCount > 0 && unpricedRowCount === 0 ? knownSubtotalUsd : null,
	};
}
