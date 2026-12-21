import type { CostRollupResult } from "@tedix/db/queries/billing/cost-rollups";

export interface UsageCounters {
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalTokens: number;
	knownSubtotalUsd: number;
	rowCount: number;
	pricedRowCount: number;
	unpricedRowCount: number;
	unpricedTokens: number;
	reviewedEstimateRowCount: number;
	reviewedEstimateTokens: number;
	reviewedEstimateMicros: number;
	sourceRetiredRowCount: number;
}

/**
 * Calls that share every attribute organization usage reports by, already
 * normalized exactly like ledger rows. `latest*` is the newest call in ledger
 * order, so folding contributions newest-first preserves the row-by-row
 * first-seen order that breaks cost ties.
 */
export interface UsageContribution extends UsageCounters {
	latestSnapshotAt: string;
	latestCallId: string;
	day: string;
	tediId: string;
	tediName: string;
	tediSlug: string;
	sessionType: string;
	source: string;
	model: string;
	provider: string | null;
	providerResource: string | null;
	providerBaseUrl: string | null;
	deployment: string | null;
}

export function emptyCounters(): UsageCounters {
	return {
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheWriteTokens: 0,
		totalTokens: 0,
		knownSubtotalUsd: 0,
		rowCount: 0,
		pricedRowCount: 0,
		unpricedRowCount: 0,
		unpricedTokens: 0,
		reviewedEstimateRowCount: 0,
		reviewedEstimateTokens: 0,
		reviewedEstimateMicros: 0,
		sourceRetiredRowCount: 0,
	};
}

export function addCounters(target: UsageCounters, add: UsageCounters) {
	target.totalInputTokens += add.totalInputTokens;
	target.totalOutputTokens += add.totalOutputTokens;
	target.totalCacheReadTokens += add.totalCacheReadTokens;
	target.totalCacheWriteTokens += add.totalCacheWriteTokens;
	target.totalTokens += add.totalTokens;
	target.knownSubtotalUsd += add.knownSubtotalUsd;
	target.rowCount += add.rowCount;
	target.pricedRowCount += add.pricedRowCount;
	target.unpricedRowCount += add.unpricedRowCount;
	target.unpricedTokens += add.unpricedTokens;
	target.reviewedEstimateRowCount += add.reviewedEstimateRowCount;
	target.reviewedEstimateTokens += add.reviewedEstimateTokens;
	target.reviewedEstimateMicros += add.reviewedEstimateMicros;
	target.sourceRetiredRowCount += add.sourceRetiredRowCount;
}

/** Same attribution normalization `normalizeLedgerRows` applies to raw rows. */
export function rollupContribution(row: CostRollupResult): UsageContribution {
	const model = row.model?.trim() ? row.model : "unknown";
	const sessionType = row.sessionType || "unattributed";
	const isKernelRow = !row.tediId && sessionType === "kernel";
	return {
		latestSnapshotAt: row.latestSnapshotAt,
		latestCallId: row.latestCallId,
		day: row.day,
		tediId: row.tediId ?? (isKernelRow ? "kernel" : "unattributed"),
		tediName:
			row.tediName ??
			(row.tediId ? "Unknown tedi" : isKernelRow ? "Kernel" : "Unattributed"),
		tediSlug:
			row.tediSlug ??
			(row.tediId ? "unknown" : isKernelRow ? "kernel" : "unattributed"),
		sessionType,
		source: row.source,
		model,
		provider: row.provider ?? null,
		providerResource: row.providerResource ?? null,
		providerBaseUrl: row.providerBaseUrl ?? null,
		deployment: row.deployment ?? (model !== "unknown" ? model : null),
		totalInputTokens: row.inputTokens,
		totalOutputTokens: row.outputTokens,
		totalCacheReadTokens: row.cacheReadTokens,
		totalCacheWriteTokens: row.cacheWriteTokens,
		totalTokens: row.totalTokens,
		knownSubtotalUsd: row.estimatedCostUsd,
		rowCount: row.callCount,
		pricedRowCount: row.pricedCallCount,
		unpricedRowCount: row.callCount - row.pricedCallCount,
		unpricedTokens: row.unpricedTokens,
		reviewedEstimateRowCount: row.reviewedCallCount,
		reviewedEstimateTokens: row.reviewedTokens,
		reviewedEstimateMicros: row.reviewedCostMicros,
		sourceRetiredRowCount: row.retiredCallCount,
	};
}
