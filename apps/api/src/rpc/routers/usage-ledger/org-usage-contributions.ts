import type { UsageContribution, UsageCounters } from "./counters";
import type { NormalizedLedgerRow, ReviewedCost } from "./normalize-quality";

export type UsageAggregate = UsageCounters & {
	totalCostUsd: number | null;
	costCompleteness: "complete" | "partial" | "unknown";
};

export function ledgerContribution(
	row: NormalizedLedgerRow<ReviewedCost>,
): UsageContribution {
	const priced = row.estimatedCostUsd !== null;
	return {
		latestSnapshotAt: row.snapshotAt,
		latestCallId: row.id,
		day: row.snapshotAt.slice(0, 10),
		tediId: row.tediId,
		tediName: row.tediName,
		tediSlug: row.tediSlug,
		sessionType: row.sessionType,
		source: row.source,
		model: row.model,
		provider: row.provider,
		providerResource: row.providerResource,
		providerBaseUrl: row.providerBaseUrl,
		deployment: row.deployment,
		totalInputTokens: row.inputTokens,
		totalOutputTokens: row.outputTokens,
		totalCacheReadTokens: row.cacheReadTokens,
		totalCacheWriteTokens: row.cacheWriteTokens,
		totalTokens: row.totalTokens,
		knownSubtotalUsd: row.estimatedCostUsd ?? 0,
		rowCount: 1,
		pricedRowCount: priced ? 1 : 0,
		unpricedRowCount: priced ? 0 : 1,
		unpricedTokens: priced ? 0 : row.totalTokens,
		reviewedEstimateRowCount: row.providerCostEvidence ? 1 : 0,
		reviewedEstimateTokens: row.providerCostEvidence ? row.totalTokens : 0,
		reviewedEstimateMicros:
			row.providerCostEvidence?.providerEstimatedCostMicros ?? 0,
		sourceRetiredRowCount: row.sourceRetired ? 1 : 0,
	};
}

export function completedAggregate<T extends UsageCounters>(
	value: T,
): T & UsageAggregate {
	const costCompleteness =
		value.pricedRowCount === 0
			? "unknown"
			: value.unpricedRowCount > 0
				? "partial"
				: "complete";
	return {
		...value,
		costCompleteness,
		totalCostUsd:
			costCompleteness === "complete" ? value.knownSubtotalUsd : null,
	};
}

export function byKnownCost<T extends UsageCounters>(values: Iterable<T>) {
	return [...values]
		.map(completedAggregate)
		.sort((a, b) => b.knownSubtotalUsd - a.knownSubtotalUsd);
}
