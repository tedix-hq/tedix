export interface BillingDataQualityIssue {
	code:
		| "unknown_model"
		| "unpriced_tokens"
		| "ingestion_quarantined"
		| "empty_ledger";
	severity: "warning" | "critical";
	message: string;
	rowCount: number;
	totalTokens: number;
	totalCostUsd: number;
	tokenShare: number | null;
	costShare: number | null;
}

export interface BillingDataQualityTedi {
	tediId: string;
	tediName: string;
	tediSlug: string;
	rowCount: number;
	totalTokens: number;
	totalCostUsd: number;
	issueRowCount: number;
	issueTokens: number;
	issueCostUsd: number;
	issueTokenShare: number | null;
	issueCostShare: number | null;
}

export interface BillingDataQualityProblemRow {
	id: string;
	tediId: string;
	tediName: string;
	tediSlug: string;
	snapshotAt: string;
	model: string;
	source: string;
	sessionType: string;
	totalTokens: number;
	estimatedCostUsd: number | null;
	flags: BillingDataQualityIssue["code"][];
}

export interface BillingDataQuality {
	level: "ok" | "warning" | "critical";
	score: number;
	rowCount: number;
	issueRowCount: number;
	totalTokens: number;
	issueTokens: number;
	totalCostUsd: number;
	issueCostUsd: number;
	issueTokenShare: number | null;
	issueCostShare: number | null;
	pricedTokenShare: number | null;
	unknownModelTokenShare: number | null;
	zeroCostTokenShare: number | null;
	issues: BillingDataQualityIssue[];
	byTedi: BillingDataQualityTedi[];
	recentProblemRows: BillingDataQualityProblemRow[];
	recommendations: string[];
}

export function share(numerator: number, denominator: number): number | null {
	return denominator > 0 ? numerator / denominator : null;
}

export function severityForQualityIssue(
	code: BillingDataQualityIssue["code"],
	tokenShare: number | null,
	costShare: number | null,
): BillingDataQualityIssue["severity"] {
	const token = tokenShare ?? 0;
	const cost = costShare ?? 0;
	if (code === "unpriced_tokens" || code === "unknown_model") {
		return token >= 0.05 ? "critical" : "warning";
	}
	if (code === "ingestion_quarantined") {
		return cost >= 0.1 || token >= 0.1 ? "critical" : "warning";
	}
	return "warning";
}
