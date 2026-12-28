import type { ProviderCostEvidenceProjection } from "@tedix/api-contract/schemas/provider-cost-evidence";
import type { TediCallCost } from "@tedix/db/schema/tedi-usage";
import type { BillingDataQualityIssue } from "./quality-issues";

// The pure ledger calculations also run in the OS sample server, without
// a database client or Worker bindings.
export type LedgerInput = Omit<TediCallCost, "sequence"> & {
	providerCostEvidence: ProviderCostEvidenceProjection | null;
	sourceRetired: boolean;
	tediName: string | null;
	tediSlug: string | null;
};

/** The 3 sessionType values a direct AI-Gateway-log row can carry. */
export type LedgerSessionType =
	| "tedi"
	| "tedi_observer"
	| "kernel"
	| "unattributed";

/** What totals read from a reviewed estimate; a daily rollup keeps only this. */
export type ReviewedCost = Pick<
	ProviderCostEvidenceProjection,
	| "providerEstimatedCostMicros"
	| "originalDataQuality"
	| "originalCostBasis"
	| "originalEstimatedCostUsd"
>;

export interface NormalizedLedgerRow<
	Evidence extends ReviewedCost = ProviderCostEvidenceProjection,
> {
	/** Calls this row stands for: a daily rollup bucket folds many; raw rows are 1. */
	calls?: number;
	providerCostEvidence: Evidence | null;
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
	embeddedAttribution: LedgerInput["embeddedAttribution"];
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
	costBasis: LedgerInput["costBasis"];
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

/**
 * Billing category derived straight from the gateway log row's own
 * sessionType — direct attribution, no source-based special-casing (every
 * row now comes from the single `ai-gateway-log` source).
 */
export function billingCategory(sessionType: LedgerSessionType): string {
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
	row: NormalizedLedgerRow<ReviewedCost>,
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

export function normalizeEstimatedCost(
	row: LedgerInput,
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

export function withReconciliation<Evidence extends ReviewedCost>(
	row: NormalizedLedgerRow<Evidence>,
): NormalizedLedgerRow<Evidence> {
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
