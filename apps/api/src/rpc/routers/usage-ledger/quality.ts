import { type NormalizedLedgerRow, qualityFlags } from "./normalize-quality";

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

interface BillingDataQualityTedi {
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

interface BillingDataQualityProblemRow {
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

const QUALITY_MESSAGES: Record<BillingDataQualityIssue["code"], string> = {
	unknown_model:
		"Rows contain nonzero usage whose model could not be resolved.",
	unpriced_tokens: "Rows have no attested cost; explicit known zero is priced.",
	ingestion_quarantined:
		"Rows were flagged by the AI Gateway ingestion job itself (failed call or no pricing-table match) and are excluded from spend totals.",
	empty_ledger:
		"No usage rows in this window — cost cannot be attested, and this is indistinguishable from a fully failed ingestion.",
};

function severityForQualityIssue(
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

/**
 * An EMPTY ledger is not a CLEAN ledger.
 *
 * With zero rows the scoring below degenerates to the perfect result: no rows ⇒
 * no issues ⇒ `level: "ok"`, and every debt share is null-coalesced away so
 * `maxDebtShare` is 0 ⇒ `score: 1`, with the recommendation "Ledger quality is
 * clean for this window." That is a false healthy: it is exactly what a totally
 * broken ingestion pipeline looks like from here (for example
 * `ingestGatewayLogCosts` failing every AI Gateway fetch and swallowing it).
 *
 * We cannot distinguish "genuinely quiet org" from "ingestion is down" here —
 * this function only sees rows. So we must not claim either. Zero rows now
 * reports `warning` / score 0 and says plainly that no attestation is possible,
 * pointing at the ingestion cron as the first thing to check. Fail loud, not
 * healthy — the same rule the capability gate learned
 * (decisions/agent-capability-mutation-gate.md).
 *
 * This is load-bearing for more than a dashboard: `cost-latency-anomaly-watcher`
 * exists to alert on "spend up 2x vs the 7-day baseline". With an empty ledger
 * both sides read 0, so it could never fire — a watchdog structurally incapable
 * of barking.
 */
export function buildDataQuality(
	rows: NormalizedLedgerRow[],
): BillingDataQuality {
	if (rows.length === 0) {
		return {
			level: "warning",
			score: 0,
			rowCount: 0,
			issueRowCount: 0,
			totalTokens: 0,
			issueTokens: 0,
			totalCostUsd: 0,
			issueCostUsd: 0,
			issueTokenShare: null,
			issueCostShare: null,
			pricedTokenShare: null,
			unknownModelTokenShare: null,
			zeroCostTokenShare: null,
			issues: [
				{
					code: "empty_ledger",
					severity: "warning",
					message:
						"No usage rows in this window — cost cannot be attested. This is indistinguishable from a fully failed ingestion, so it is NOT reported as clean.",
					rowCount: 0,
					totalTokens: 0,
					totalCostUsd: 0,
					tokenShare: null,
					costShare: null,
				},
			],
			byTedi: [],
			recentProblemRows: [],
			recommendations: [
				"Zero usage rows: verify the gateway-cost-ingestion cron (*/15) is actually ingesting — a persistent AI Gateway auth/fetch failure produces exactly this shape. Check the scheduled-handler logs for `[gateway-cost-ingestion]` failures before trusting a $0 total.",
			],
		};
	}

	const issueStats = new Map<
		BillingDataQualityIssue["code"],
		{ rowCount: number; totalTokens: number; totalCostUsd: number }
	>();
	const tediStats = new Map<string, BillingDataQualityTedi>();
	const recentProblemRows: BillingDataQualityProblemRow[] = [];

	let totalTokens = 0;
	let totalCostUsd = 0;
	let issueTokens = 0;
	let issueCostUsd = 0;
	let pricedTokens = 0;
	let unknownModelTokens = 0;
	let zeroCostTokens = 0;
	let rowCount = 0;
	let issueRowCount = 0;

	for (const row of rows) {
		const calls = row.calls ?? 1;
		rowCount += calls;
		totalTokens += row.totalTokens;
		totalCostUsd += row.estimatedCostUsd ?? 0;
		if (row.estimatedCostUsd !== null) {
			pricedTokens += row.totalTokens;
		}

		let tedi = tediStats.get(row.tediId);
		if (!tedi) {
			tedi = {
				tediId: row.tediId,
				tediName: row.tediName,
				tediSlug: row.tediSlug,
				rowCount: 0,
				totalTokens: 0,
				totalCostUsd: 0,
				issueRowCount: 0,
				issueTokens: 0,
				issueCostUsd: 0,
				issueTokenShare: null,
				issueCostShare: null,
			};
			tediStats.set(row.tediId, tedi);
		}
		tedi.rowCount += calls;
		tedi.totalTokens += row.totalTokens;
		tedi.totalCostUsd += row.estimatedCostUsd ?? 0;

		const flags = qualityFlags(row);
		if (flags.length === 0) continue;

		issueRowCount += calls;
		issueTokens += row.totalTokens;
		issueCostUsd += row.estimatedCostUsd ?? 0;
		tedi.issueRowCount += calls;
		tedi.issueTokens += row.totalTokens;
		tedi.issueCostUsd += row.estimatedCostUsd ?? 0;

		if (flags.includes("unknown_model")) unknownModelTokens += row.totalTokens;
		if (flags.includes("unpriced_tokens")) zeroCostTokens += row.totalTokens;

		for (const flag of flags) {
			const stats = issueStats.get(flag) ?? {
				rowCount: 0,
				totalTokens: 0,
				totalCostUsd: 0,
			};
			stats.rowCount += calls;
			stats.totalTokens += row.totalTokens;
			stats.totalCostUsd += row.estimatedCostUsd ?? 0;
			issueStats.set(flag, stats);
		}

		if (row.calls === undefined && recentProblemRows.length < 25) {
			recentProblemRows.push({
				id: row.id,
				tediId: row.tediId,
				tediName: row.tediName,
				tediSlug: row.tediSlug,
				snapshotAt: row.snapshotAt,
				model: row.model,
				source: row.source,
				sessionType: row.sessionType,
				totalTokens: row.totalTokens,
				estimatedCostUsd: row.estimatedCostUsd,
				flags,
			});
		}
	}

	const issues = [...issueStats.entries()]
		.map(([code, stats]) => {
			const tokenShare = share(stats.totalTokens, totalTokens);
			const costShare = share(stats.totalCostUsd, totalCostUsd);
			return {
				code,
				severity: severityForQualityIssue(code, tokenShare, costShare),
				message: QUALITY_MESSAGES[code],
				rowCount: stats.rowCount,
				totalTokens: stats.totalTokens,
				totalCostUsd: stats.totalCostUsd,
				tokenShare,
				costShare,
			};
		})
		.sort((a, b) => {
			const severityOrder = { critical: 0, warning: 1 };
			return (
				severityOrder[a.severity] - severityOrder[b.severity] ||
				b.totalTokens - a.totalTokens ||
				b.totalCostUsd - a.totalCostUsd
			);
		});

	const byTedi = [...tediStats.values()]
		.map((tedi) => ({
			...tedi,
			issueTokenShare: share(tedi.issueTokens, tedi.totalTokens),
			issueCostShare: share(tedi.issueCostUsd, tedi.totalCostUsd),
		}))
		.sort(
			(a, b) =>
				b.issueCostUsd - a.issueCostUsd ||
				b.issueTokens - a.issueTokens ||
				b.totalCostUsd - a.totalCostUsd,
		);

	const issueTokenShare = share(issueTokens, totalTokens);
	const issueCostShare = share(issueCostUsd, totalCostUsd);
	const pricedTokenShare = share(pricedTokens, totalTokens);
	const unknownModelTokenShare = share(unknownModelTokens, totalTokens);
	const zeroCostTokenShare = share(zeroCostTokens, totalTokens);

	const maxDebtShare = Math.max(
		issueTokenShare ?? 0,
		issueCostShare ?? 0,
		1 - (pricedTokenShare ?? 1),
	);
	const score = Math.max(0, Math.min(1, 1 - maxDebtShare));
	const level = issues.some((issue) => issue.severity === "critical")
		? "critical"
		: issues.length > 0
			? "warning"
			: "ok";

	const recommendations: string[] = [];
	if ((zeroCostTokenShare ?? 0) > 0) {
		const knownUnpricedShare =
			(zeroCostTokenShare ?? 0) - (unknownModelTokenShare ?? 0);
		recommendations.push(
			knownUnpricedShare > 0.001
				? "Unpriced rows are excluded from invoice-ready totals; verify execution identity and governed rate coverage for future calls. Historical held rows are not automatically repriced."
				: "Remaining unpriced rows have unresolved model attribution; inspect their original gateway evidence before using them for tier overages.",
		);
	}
	if ((unknownModelTokenShare ?? 0) > 0) {
		recommendations.push(
			"Unknown-model rows are quarantined from invoice-ready totals; check the AI Gateway log rows for missing model metadata.",
		);
	}
	if (recommendations.length === 0) {
		recommendations.push(
			"Ledger quality is clean for this window; keep provider invoice reconciliation as the next control.",
		);
	}

	return {
		level,
		score,
		rowCount,
		issueRowCount,
		totalTokens,
		issueTokens,
		totalCostUsd,
		issueCostUsd,
		issueTokenShare,
		issueCostShare,
		pricedTokenShare,
		unknownModelTokenShare,
		zeroCostTokenShare,
		issues,
		byTedi,
		recentProblemRows,
		recommendations,
	};
}

export function mergeDataQuality(
	parts: BillingDataQuality[],
	totals: { totalTokens: number; knownSubtotalUsd: number },
): BillingDataQuality | null {
	const issueStats = new Map<
		BillingDataQualityIssue["code"],
		{ rowCount: number; totalTokens: number; totalCostUsd: number }
	>();
	const tediStats = new Map<string, BillingDataQualityTedi>();
	const recentProblemRows: BillingDataQualityProblemRow[] = [];
	let rowCount = 0;
	let issueRowCount = 0;
	let issueTokens = 0;
	let issueCostUsd = 0;
	let pricedTokens = 0;
	let unknownModelTokens = 0;
	let zeroCostTokens = 0;

	for (const quality of parts) {
		rowCount += quality.rowCount;
		issueRowCount += quality.issueRowCount;
		issueTokens += quality.issueTokens;
		issueCostUsd += quality.issueCostUsd;
		pricedTokens += (quality.pricedTokenShare ?? 0) * quality.totalTokens;
		unknownModelTokens +=
			(quality.unknownModelTokenShare ?? 0) * quality.totalTokens;
		zeroCostTokens += (quality.zeroCostTokenShare ?? 0) * quality.totalTokens;

		for (const issue of quality.issues) {
			if (issue.code === "empty_ledger") continue;
			const existing = issueStats.get(issue.code) ?? {
				rowCount: 0,
				totalTokens: 0,
				totalCostUsd: 0,
			};
			existing.rowCount += issue.rowCount;
			existing.totalTokens += issue.totalTokens;
			existing.totalCostUsd += issue.totalCostUsd;
			issueStats.set(issue.code, existing);
		}

		for (const tedi of quality.byTedi) {
			const existing = tediStats.get(tedi.tediId);
			if (!existing) {
				tediStats.set(tedi.tediId, { ...tedi });
				continue;
			}
			existing.rowCount += tedi.rowCount;
			existing.totalTokens += tedi.totalTokens;
			existing.totalCostUsd += tedi.totalCostUsd;
			existing.issueRowCount += tedi.issueRowCount;
			existing.issueTokens += tedi.issueTokens;
			existing.issueCostUsd += tedi.issueCostUsd;
		}

		for (const problem of quality.recentProblemRows) {
			if (recentProblemRows.length >= 25) break;
			recentProblemRows.push(problem);
		}
	}

	if (rowCount === 0) return null;

	const issues = [...issueStats.entries()]
		.map(([code, stats]) => {
			const tokenShare = share(stats.totalTokens, totals.totalTokens);
			const costShare = share(stats.totalCostUsd, totals.knownSubtotalUsd);
			return {
				code,
				severity: severityForQualityIssue(code, tokenShare, costShare),
				message: QUALITY_MESSAGES[code],
				rowCount: stats.rowCount,
				totalTokens: stats.totalTokens,
				totalCostUsd: stats.totalCostUsd,
				tokenShare,
				costShare,
			};
		})
		.sort((a, b) => {
			const severityOrder = { critical: 0, warning: 1 };
			return (
				severityOrder[a.severity] - severityOrder[b.severity] ||
				b.totalTokens - a.totalTokens ||
				b.totalCostUsd - a.totalCostUsd
			);
		});

	const byTediQuality = [...tediStats.values()]
		.map((tedi) => ({
			...tedi,
			issueTokenShare: share(tedi.issueTokens, tedi.totalTokens),
			issueCostShare: share(tedi.issueCostUsd, tedi.totalCostUsd),
		}))
		.sort(
			(a, b) =>
				b.issueCostUsd - a.issueCostUsd ||
				b.issueTokens - a.issueTokens ||
				b.totalCostUsd - a.totalCostUsd,
		);

	const issueTokenShare = share(issueTokens, totals.totalTokens);
	const issueCostShare = share(issueCostUsd, totals.knownSubtotalUsd);
	const pricedTokenShare = share(pricedTokens, totals.totalTokens);
	const unknownModelTokenShare = share(unknownModelTokens, totals.totalTokens);
	const zeroCostTokenShare = share(zeroCostTokens, totals.totalTokens);
	const maxDebtShare = Math.max(
		issueTokenShare ?? 0,
		issueCostShare ?? 0,
		1 - (pricedTokenShare ?? 1),
	);
	return {
		level: issues.some((issue) => issue.severity === "critical")
			? "critical"
			: issues.length > 0
				? "warning"
				: "ok",
		score: Math.max(0, Math.min(1, 1 - maxDebtShare)),
		rowCount,
		issueRowCount,
		totalTokens: totals.totalTokens,
		issueTokens,
		totalCostUsd: totals.knownSubtotalUsd,
		issueCostUsd,
		issueTokenShare,
		issueCostShare,
		pricedTokenShare,
		unknownModelTokenShare,
		zeroCostTokenShare,
		issues,
		byTedi: byTediQuality,
		recentProblemRows,
		recommendations:
			(zeroCostTokenShare ?? 0) > 0
				? [
						(zeroCostTokenShare ?? 0) - (unknownModelTokenShare ?? 0) > 0.001
							? "Unpriced rows are excluded from invoice-ready totals; verify execution identity and governed rate coverage for future calls. Historical held rows are not automatically repriced."
							: "Remaining unpriced rows have unresolved model attribution; inspect their original gateway evidence before using them for tier overages.",
						...((unknownModelTokenShare ?? 0) > 0
							? [
									"Unknown-model rows are quarantined from invoice-ready totals; check the AI Gateway log rows for missing model metadata.",
								]
							: []),
					]
				: (unknownModelTokenShare ?? 0) > 0
					? [
							"Unknown-model rows are quarantined from invoice-ready totals; check the AI Gateway log rows for missing model metadata.",
						]
					: [
							"Ledger quality is clean for this window; keep provider invoice reconciliation as the next control.",
						],
	};
}
