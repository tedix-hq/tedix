import type { OrgCallCostLedgerRow } from "@tedix/db/queries/usage-ledger";
import {
	billingCategory,
	type LedgerSessionType,
	type NormalizedLedgerRow,
	normalizeEstimatedCost,
	withReconciliation,
} from "./normalize-quality";

export type {
	LedgerSessionType,
	NormalizedLedgerRow,
} from "./normalize-quality";
export { qualityFlags } from "./normalize-quality";

export const USAGE_ATTRIBUTION_VERSION = "immutable-execution-v3";
export const UNATTRIBUTED_SESSION_TYPE: LedgerSessionType = "unattributed";

export function normalizeLedgerRows(
	rows: OrgCallCostLedgerRow[],
): NormalizedLedgerRow[] {
	return rows.map((row) => {
		const sessionType = (row.sessionType ||
			UNATTRIBUTED_SESSION_TYPE) as LedgerSessionType;
		const isKernelRow = !row.tediId && sessionType === "kernel";
		const tediId = row.tediId ?? (isKernelRow ? "kernel" : "unattributed");
		const tediName =
			row.tediName ??
			(row.tediId ? "Unknown tedi" : isKernelRow ? "Kernel" : "Unattributed");
		const tediSlug =
			row.tediSlug ??
			(row.tediId ? "unknown" : isKernelRow ? "kernel" : "unattributed");
		const model = row.model?.trim() ? row.model : "unknown";
		const deployment = row.deployment ?? (model !== "unknown" ? model : null);
		const providerResource = row.providerResource ?? null;
		const providerBaseUrl = row.providerBaseUrl ?? null;
		const runId = row.runId ?? null;
		const workItemId = row.workItemId ?? null;
		const sessionKeyHash = row.sessionKeyHash ?? null;
		const dataQuality = row.dataQuality;
		const cost = normalizeEstimatedCost(row);
		return withReconciliation({
			id: row.id,
			providerCostEvidence: row.providerCostEvidence,
			sourceRetired: row.sourceRetired,
			// The ledger intentionally includes org-scoped platform/kernel rows with
			// no tedi. Give them a stable aggregate key instead of dropping them.
			tediId,
			tediName,
			tediSlug,
			snapshotAt: row.snapshotAt,
			model,
			provider: row.provider ?? null,
			providerResource,
			providerBaseUrl,
			deployment,
			runId,
			workItemId,
			sessionKeyHash,
			embeddedAttribution: row.embeddedAttribution ?? null,
			sessionType,
			source: row.source,
			inputTokens: row.inputTokens,
			outputTokens: row.outputTokens,
			cacheReadTokens: row.cacheReadTokens,
			cacheWriteTokens: row.cacheWriteTokens,
			totalTokens: row.totalTokens,
			estimatedCostUsd: cost.estimatedCostUsd,
			callDurationMs: row.callDurationMs,
			executionId: row.executionId,
			rawEstimatedCostUsd: cost.rawEstimatedCostUsd,
			costBasis: cost.costBasis,
			rateVersionId: cost.rateVersionId,
			costReason: cost.costReason,
			dataQuality,
			sessionCount: row.sessionCount,
			createdAt: row.createdAt ?? null,
			billingCategory: billingCategory(sessionType),
			billable: false,
			billableTokens: 0,
			billableCostUsd: 0,
			invoiceReady: false,
			invoiceReadyTokens: 0,
			invoiceReadyCostUsd: 0,
			reconciliationStatus: "quarantined",
			reconciliationReasons: [],
			quarantinedTokens: row.totalTokens,
			quarantinedCostUsd: cost.estimatedCostUsd ?? 0,
			pricingVersion:
				row.providerCostEvidence?.versionId ??
				row.rateVersionId ??
				row.costBasis,
			attributionVersion: USAGE_ATTRIBUTION_VERSION,
		});
	});
}

/** One daily rollup grain, attribution already normalized like a ledger row. */
interface LedgerRollupGrain {
	latestSnapshotAt: string;
	latestCallId: string;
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
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	/** Effective attested cost of the priced calls, reviewed estimates included. */
	estimatedCostUsd: number;
	callCount: number;
	pricedCallCount: number;
	unpricedTokens: number;
	reviewedCallCount: number;
	reviewedTokens: number;
	reviewedCostMicros: number;
	retiredCallCount: number;
}

/**
 * A rollup grain as up to three weighted ledger rows: its unpriced calls, its
 * reviewed-estimate calls and its other priced calls, so a closed day folds
 * into the drilldown without reading every raw row. Input, output and cache
 * detail sit on one bucket; retired calls count among the priced ones. A
 * rollup does not keep why a call went unpriced, so every unpriced call
 * counts as flagged by ingestion, as nearly all are.
 */
export function rollupLedgerRows(
	grain: LedgerRollupGrain,
): NormalizedLedgerRow[] {
	const sessionType = grain.sessionType as LedgerSessionType;
	const unpricedCalls = grain.callCount - grain.pricedCallCount;
	const pricedCalls = grain.pricedCallCount - grain.reviewedCallCount;
	const detailOn =
		pricedCalls > 0 ? "priced" : unpricedCalls > 0 ? "unpriced" : "reviewed";
	const reviewedUsd = grain.reviewedCostMicros / 1_000_000;
	const bucket = (
		suffix: string,
		calls: number,
		totalTokens: number,
		estimatedCostUsd: number | null,
		reviewedMicros: number | null,
	): NormalizedLedgerRow =>
		withReconciliation({
			calls,
			id: `${grain.latestCallId}:${suffix}`,
			providerCostEvidence:
				reviewedMicros === null
					? null
					: // Internal stand-in: only the cost and original quality are read.
						({
							providerEstimatedCostMicros: reviewedMicros,
							originalDataQuality: "quarantined_no_pricing",
							originalCostBasis: "unknown",
							originalEstimatedCostUsd: null,
						} as unknown as NonNullable<
							NormalizedLedgerRow["providerCostEvidence"]
						>),
			sourceRetired: false,
			tediId: grain.tediId,
			tediName: grain.tediName,
			tediSlug: grain.tediSlug,
			snapshotAt: grain.latestSnapshotAt,
			model: grain.model,
			provider: grain.provider,
			providerResource: grain.providerResource,
			providerBaseUrl: grain.providerBaseUrl,
			deployment: grain.deployment,
			runId: null,
			workItemId: null,
			sessionKeyHash: null,
			embeddedAttribution: null,
			sessionType,
			source: grain.source,
			inputTokens: suffix === detailOn ? grain.inputTokens : 0,
			outputTokens: suffix === detailOn ? grain.outputTokens : 0,
			cacheReadTokens: suffix === detailOn ? grain.cacheReadTokens : 0,
			cacheWriteTokens: suffix === detailOn ? grain.cacheWriteTokens : 0,
			totalTokens,
			estimatedCostUsd,
			callDurationMs: null,
			executionId: null,
			rawEstimatedCostUsd: estimatedCostUsd,
			costBasis: estimatedCostUsd === null ? "unknown" : "governed_estimate",
			rateVersionId: null,
			costReason: null,
			dataQuality: suffix === "priced" ? "ok" : "quarantined_no_pricing",
			sessionCount: calls,
			createdAt: null,
			billingCategory: billingCategory(sessionType),
			billable: false,
			billableTokens: 0,
			billableCostUsd: 0,
			invoiceReady: false,
			invoiceReadyTokens: 0,
			invoiceReadyCostUsd: 0,
			reconciliationStatus: "quarantined",
			reconciliationReasons: [],
			quarantinedTokens: totalTokens,
			quarantinedCostUsd: estimatedCostUsd ?? 0,
			pricingVersion: "daily-rollup",
			attributionVersion: USAGE_ATTRIBUTION_VERSION,
		});
	return [
		unpricedCalls > 0 &&
			bucket("unpriced", unpricedCalls, grain.unpricedTokens, null, null),
		grain.reviewedCallCount > 0 &&
			bucket(
				"reviewed",
				grain.reviewedCallCount,
				grain.reviewedTokens,
				reviewedUsd,
				grain.reviewedCostMicros,
			),
		pricedCalls > 0 &&
			bucket(
				"priced",
				pricedCalls,
				grain.totalTokens - grain.unpricedTokens - grain.reviewedTokens,
				Math.max(0, grain.estimatedCostUsd - reviewedUsd),
				null,
			),
	].filter((row): row is NormalizedLedgerRow => row !== false);
}
