import type { OrgCallCostLedgerRow } from "@tedix/db/queries/usage-ledger";
import type { BillingDataQualityIssue } from "./usage-ledger-quality";

/** The 3 sessionType values a direct AI-Gateway-log row can carry. */
export type LedgerSessionType =
	| "tedi"
	| "tedi_observer"
	| "kernel"
	| "unattributed";

export interface NormalizedLedgerRow {
	/** Calls this row stands for: a daily rollup bucket folds many; raw rows are 1. */
	calls?: number;
	providerCostEvidence: OrgCallCostLedgerRow["providerCostEvidence"];
	sourceRetired: boolean;
	id: string;
	tediId: string;
	tediName: string;
	tediSlug: string;
	snapshotAt: string;
	model: string;
	provider: string | null;
	providerResource: string | null;
	providerBaseUrl: string | null;
	deployment: string | null;
	runId: string | null;
	workItemId: string | null;
	sessionKeyHash: string | null;
	embeddedAttribution: OrgCallCostLedgerRow["embeddedAttribution"];
	sessionType: LedgerSessionType;
	source: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	callDurationMs: number | null;
	executionId: string | null;
	rawEstimatedCostUsd: number | null;
	costBasis: OrgCallCostLedgerRow["costBasis"];
	rateVersionId: string | null;
	costReason: string | null;
	/** Ingestion-time data-quality flag carried straight from `tedi_call_costs`. */
	dataQuality: "ok" | "quarantined_no_pricing" | "quarantined_failed";
	sessionCount: number;
	createdAt: string | null;
	billingCategory: string;
	billable: boolean;
	billableTokens: number;
	billableCostUsd: number;
	invoiceReady: boolean;
	invoiceReadyTokens: number;
	invoiceReadyCostUsd: number;
	reconciliationStatus: "ready" | "quarantined";
	reconciliationReasons: BillingDataQualityIssue["code"][];
	quarantinedTokens: number;
	quarantinedCostUsd: number;
	pricingVersion: string;
	attributionVersion: string;
}

export const USAGE_ATTRIBUTION_VERSION = "immutable-execution-v3";
export const UNATTRIBUTED_SESSION_TYPE: LedgerSessionType = "unattributed";

/**
 * Billing category derived straight from the gateway log row's own
 * sessionType — direct attribution, no source-based special-casing (every
 * row now comes from the single `ai-gateway-log` source).
 */
function billingCategory(sessionType: LedgerSessionType): string {
	switch (sessionType) {
		case "tedi":
			return "main_agent";
		case "tedi_observer":
			return "automation";
		case "kernel":
			return "kernel";
		default:
			return "unattributed";
	}
}

function qualityFlagsForValues(
	row: Pick<
		NormalizedLedgerRow,
		"model" | "totalTokens" | "estimatedCostUsd" | "dataQuality"
	>,
): BillingDataQualityIssue["code"][] {
	const flags: BillingDataQualityIssue["code"][] = [];
	if (!row.model.trim() || row.model === "unknown") flags.push("unknown_model");
	if (row.estimatedCostUsd === null) {
		flags.push("unpriced_tokens");
	}
	if (row.dataQuality !== "ok") flags.push("ingestion_quarantined");
	return flags;
}

export function qualityFlags(
	row: NormalizedLedgerRow,
): BillingDataQualityIssue["code"][] {
	return row.reconciliationReasons.length > 0
		? row.reconciliationReasons
		: qualityFlagsForValues(row);
}

// Every quality flag currently defined quarantines the row from invoice-ready
// totals — direct per-call attribution leaves no "known issue, still billable"
// middle ground the way the old session-bracketing model did.
function isQuarantineReason(_code: BillingDataQualityIssue["code"]): boolean {
	return true;
}

function normalizeEstimatedCost(
	row: OrgCallCostLedgerRow,
): Pick<
	NormalizedLedgerRow,
	| "estimatedCostUsd"
	| "rawEstimatedCostUsd"
	| "costBasis"
	| "rateVersionId"
	| "costReason"
> {
	const amount = row.estimatedCostUsd;
	const evidence = row.providerCostEvidence;
	return {
		estimatedCostUsd:
			evidence !== null && evidence !== undefined
				? evidence.providerEstimatedCostMicros / 1_000_000
				: row.dataQuality === "ok" &&
					  row.costBasis !== "unknown" &&
					  typeof amount === "number" &&
					  Number.isFinite(amount) &&
					  amount >= 0
					? amount
					: null,
		rawEstimatedCostUsd: amount,
		costBasis: row.costBasis,
		rateVersionId: row.rateVersionId,
		costReason: row.costReason,
	};
}

function withReconciliation(row: NormalizedLedgerRow): NormalizedLedgerRow {
	const reconciliationReasons = qualityFlagsForValues(row);
	const quarantineReasons = reconciliationReasons.filter(isQuarantineReason);
	const invoiceReady =
		row.providerCostEvidence === null &&
		!row.sourceRetired &&
		quarantineReasons.length === 0;
	const billable = invoiceReady;
	return {
		...row,
		billable,
		billableTokens: billable ? row.totalTokens : 0,
		billableCostUsd: billable ? row.estimatedCostUsd! : 0,
		invoiceReady,
		invoiceReadyTokens: invoiceReady ? row.totalTokens : 0,
		invoiceReadyCostUsd: invoiceReady ? row.estimatedCostUsd! : 0,
		reconciliationStatus: invoiceReady ? "ready" : "quarantined",
		reconciliationReasons,
		quarantinedTokens: invoiceReady ? 0 : row.totalTokens,
		quarantinedCostUsd: invoiceReady
			? 0
			: row.providerCostEvidence !== null
				? row.providerCostEvidence.originalDataQuality === "ok" &&
					row.providerCostEvidence.originalCostBasis !== "unknown" &&
					typeof row.providerCostEvidence.originalEstimatedCostUsd ===
						"number" &&
					Number.isFinite(row.providerCostEvidence.originalEstimatedCostUsd) &&
					row.providerCostEvidence.originalEstimatedCostUsd >= 0
					? row.providerCostEvidence.originalEstimatedCostUsd
					: 0
				: (row.estimatedCostUsd ?? 0),
	};
}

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
