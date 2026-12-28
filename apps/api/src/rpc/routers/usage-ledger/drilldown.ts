import {
	type NormalizedLedgerRow,
	UNATTRIBUTED_SESSION_TYPE,
	USAGE_ATTRIBUTION_VERSION,
} from "./normalize";
import type { ReviewedCost } from "./normalize-quality";
import { buildDataQuality, mergeDataQuality } from "./quality";
import { type BillingDataQuality, share } from "./quality-issues";

export type CostPeriod = "24h" | "7d" | "30d";

interface CostAggregate {
	reviewedEstimateRowCount: number;
	reviewedEstimateTokens: number;
	reviewedEstimateMicros: number;
	sourceRetiredRowCount: number;
	knownSubtotalUsd: number;
	pricedRowCount: number;
	unpricedRowCount: number;
	unpricedTokens: number;
	costCompleteness: "complete" | "partial" | "unknown";
	key: string;
	label: string;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalTokens: number;
	totalCostUsd: number | null;
	billableTokens: number;
	billableCostUsd: number;
	invoiceReadyTokens: number;
	invoiceReadyCostUsd: number;
	quarantinedTokens: number;
	quarantinedCostUsd: number;
	rowCount: number;
}

interface CostDrilldown {
	totals: {
		reviewedEstimateRowCount: number;
		reviewedEstimateTokens: number;
		reviewedEstimateMicros: number;
		sourceRetiredRowCount: number;
		knownSubtotalUsd: number;
		pricedRowCount: number;
		unpricedRowCount: number;
		unpricedTokens: number;
		costCompleteness: "complete" | "partial" | "unknown";
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		totalTokens: number;
		estimatedCostUsd: number | null;
		billableTokens: number;
		billableCostUsd: number;
		invoiceReadyTokens: number;
		invoiceReadyCostUsd: number;
		quarantinedTokens: number;
		quarantinedCostUsd: number;
		nonBillableCostUsd: number;
		unattributedCostUsd: number;
	};
	billing: {
		pricingVersion: string;
		attributionVersion: string;
		dailyRunRateUsd: number | null;
		projectedMonthlyCostUsd: number | null;
		invoiceReady: boolean;
		invoiceReadyTokenShare: number | null;
		quarantinedTokenShare: number | null;
		quarantinedCostShare: number | null;
		unattributedShare: number | null;
	};
	dataQuality: BillingDataQuality;
	byTedi: Array<
		CostAggregate & {
			tediId: string;
			tediName: string;
			tediSlug: string;
		}
	>;
	bySource: Array<
		CostAggregate & {
			source: string;
			sessionType: string;
		}
	>;
	byCategory: Array<
		CostAggregate & {
			billingCategory: string;
		}
	>;
	byModel: Array<
		CostAggregate & {
			model: string;
			provider: string | null;
			providerResource: string | null;
			deployment: string | null;
		}
	>;
	byResource: Array<
		CostAggregate & {
			provider: string | null;
			providerResource: string | null;
			providerBaseUrl: string | null;
			deployment: string | null;
		}
	>;
	daily: Array<
		CostAggregate & {
			date: string;
		}
	>;
}

const USAGE_PRICING_VERSION = "persisted-event-time-provenance";

function completeness(value: {
	pricedRowCount: number;
	unpricedRowCount: number;
}): "complete" | "partial" | "unknown" {
	return value.pricedRowCount === 0
		? "unknown"
		: value.unpricedRowCount > 0
			? "partial"
			: "complete";
}

function emptyAggregate(key: string, label: string): CostAggregate {
	return {
		key,
		label,
		knownSubtotalUsd: 0,
		reviewedEstimateRowCount: 0,
		reviewedEstimateTokens: 0,
		reviewedEstimateMicros: 0,
		sourceRetiredRowCount: 0,
		pricedRowCount: 0,
		unpricedRowCount: 0,
		unpricedTokens: 0,
		costCompleteness: "unknown",
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheWriteTokens: 0,
		totalTokens: 0,
		totalCostUsd: 0,
		billableTokens: 0,
		billableCostUsd: 0,
		invoiceReadyTokens: 0,
		invoiceReadyCostUsd: 0,
		quarantinedTokens: 0,
		quarantinedCostUsd: 0,
		rowCount: 0,
	};
}

function addToAggregate(
	aggregate: CostAggregate,
	row: NormalizedLedgerRow<ReviewedCost>,
) {
	const calls = row.calls ?? 1;
	if (row.providerCostEvidence) {
		aggregate.reviewedEstimateRowCount += calls;
		aggregate.reviewedEstimateTokens += row.totalTokens;
		aggregate.reviewedEstimateMicros +=
			row.providerCostEvidence.providerEstimatedCostMicros;
	}
	if (row.sourceRetired) aggregate.sourceRetiredRowCount += calls;
	aggregate.totalInputTokens += row.inputTokens;
	aggregate.totalOutputTokens += row.outputTokens;
	aggregate.totalCacheReadTokens += row.cacheReadTokens;
	aggregate.totalCacheWriteTokens += row.cacheWriteTokens;
	aggregate.totalTokens += row.totalTokens;
	aggregate.knownSubtotalUsd += row.estimatedCostUsd ?? 0;
	if (row.estimatedCostUsd === null) {
		aggregate.unpricedRowCount += calls;
		aggregate.unpricedTokens += row.totalTokens;
	} else aggregate.pricedRowCount += calls;
	aggregate.costCompleteness = completeness(aggregate);
	aggregate.totalCostUsd =
		aggregate.costCompleteness === "complete"
			? aggregate.knownSubtotalUsd
			: null;
	aggregate.billableTokens += row.billableTokens;
	aggregate.billableCostUsd += row.billableCostUsd;
	aggregate.invoiceReadyTokens += row.invoiceReadyTokens;
	aggregate.invoiceReadyCostUsd += row.invoiceReadyCostUsd;
	aggregate.quarantinedTokens += row.quarantinedTokens;
	aggregate.quarantinedCostUsd += row.quarantinedCostUsd;
	aggregate.rowCount += calls;
}

function sorted<T extends CostAggregate>(values: Iterable<T>): T[] {
	return [...values].sort((a, b) => b.knownSubtotalUsd - a.knownSubtotalUsd);
}

export function buildCostDrilldown(params: {
	rows: NormalizedLedgerRow<ReviewedCost>[];
	period: CostPeriod;
	days: number;
	sessionLimit?: number;
}): CostDrilldown {
	const byTedi = new Map<string, CostDrilldown["byTedi"][number]>();
	const bySource = new Map<string, CostDrilldown["bySource"][number]>();
	const byCategory = new Map<string, CostDrilldown["byCategory"][number]>();
	const byModel = new Map<string, CostDrilldown["byModel"][number]>();
	const byResource = new Map<string, CostDrilldown["byResource"][number]>();
	const daily = new Map<string, CostDrilldown["daily"][number]>();

	const totals: CostDrilldown["totals"] = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		estimatedCostUsd: null,
		knownSubtotalUsd: 0,
		reviewedEstimateRowCount: 0,
		reviewedEstimateTokens: 0,
		reviewedEstimateMicros: 0,
		sourceRetiredRowCount: 0,
		pricedRowCount: 0,
		unpricedRowCount: 0,
		unpricedTokens: 0,
		costCompleteness: "unknown" as const,
		billableTokens: 0,
		billableCostUsd: 0,
		invoiceReadyTokens: 0,
		invoiceReadyCostUsd: 0,
		quarantinedTokens: 0,
		quarantinedCostUsd: 0,
		nonBillableCostUsd: 0,
		unattributedCostUsd: 0,
	};

	for (const row of params.rows) {
		const calls = row.calls ?? 1;
		if (row.providerCostEvidence) {
			totals.reviewedEstimateRowCount += calls;
			totals.reviewedEstimateTokens += row.totalTokens;
			totals.reviewedEstimateMicros +=
				row.providerCostEvidence.providerEstimatedCostMicros;
		}
		if (row.sourceRetired) totals.sourceRetiredRowCount += calls;
		totals.inputTokens += row.inputTokens;
		totals.outputTokens += row.outputTokens;
		totals.cacheReadTokens += row.cacheReadTokens;
		totals.cacheWriteTokens += row.cacheWriteTokens;
		totals.totalTokens += row.totalTokens;
		totals.knownSubtotalUsd += row.estimatedCostUsd ?? 0;
		if (row.estimatedCostUsd === null) {
			totals.unpricedRowCount += calls;
			totals.unpricedTokens += row.totalTokens;
		} else totals.pricedRowCount += calls;
		totals.billableTokens += row.billableTokens;
		totals.billableCostUsd += row.billableCostUsd;
		totals.invoiceReadyTokens += row.invoiceReadyTokens;
		totals.invoiceReadyCostUsd += row.invoiceReadyCostUsd;
		totals.quarantinedTokens += row.quarantinedTokens;
		totals.quarantinedCostUsd += row.quarantinedCostUsd;
		if (!row.billable) totals.nonBillableCostUsd += row.estimatedCostUsd ?? 0;
		if (row.sessionType === UNATTRIBUTED_SESSION_TYPE) {
			totals.unattributedCostUsd += row.estimatedCostUsd ?? 0;
		}

		const tediKey = row.tediId;
		let tediAgg = byTedi.get(tediKey);
		if (!tediAgg) {
			tediAgg = {
				...emptyAggregate(tediKey, row.tediName || row.tediSlug),
				tediId: row.tediId,
				tediName: row.tediName,
				tediSlug: row.tediSlug,
			};
			byTedi.set(tediKey, tediAgg);
		}
		addToAggregate(tediAgg, row);

		const sourceKey = `${row.source}::${row.sessionType}`;
		let sourceAgg = bySource.get(sourceKey);
		if (!sourceAgg) {
			sourceAgg = {
				...emptyAggregate(sourceKey, `${row.source} / ${row.sessionType}`),
				source: row.source,
				sessionType: row.sessionType,
			};
			bySource.set(sourceKey, sourceAgg);
		}
		addToAggregate(sourceAgg, row);

		const categoryKey = row.billingCategory;
		let categoryAgg = byCategory.get(categoryKey);
		if (!categoryAgg) {
			categoryAgg = {
				...emptyAggregate(categoryKey, categoryKey),
				billingCategory: row.billingCategory,
			};
			byCategory.set(categoryKey, categoryAgg);
		}
		addToAggregate(categoryAgg, row);

		const modelKey = [
			row.provider ?? "unknown",
			row.providerResource ?? row.providerBaseUrl ?? "unknown",
			row.deployment ?? "",
			row.model,
		].join("::");
		let modelAgg = byModel.get(modelKey);
		if (!modelAgg) {
			modelAgg = {
				...emptyAggregate(modelKey, row.model),
				model: row.model,
				provider: row.provider,
				providerResource: row.providerResource,
				deployment: row.deployment,
			};
			byModel.set(modelKey, modelAgg);
		}
		addToAggregate(modelAgg, row);

		const resourceKey = [
			row.provider ?? "unknown",
			row.providerResource ?? row.providerBaseUrl ?? "unknown",
			row.deployment ?? "unknown",
		].join("::");
		let resourceAgg = byResource.get(resourceKey);
		if (!resourceAgg) {
			resourceAgg = {
				...emptyAggregate(
					resourceKey,
					row.providerResource ?? row.deployment ?? row.provider ?? "unknown",
				),
				provider: row.provider,
				providerResource: row.providerResource,
				providerBaseUrl: row.providerBaseUrl,
				deployment: row.deployment,
			};
			byResource.set(resourceKey, resourceAgg);
		}
		addToAggregate(resourceAgg, row);

		const date = row.snapshotAt.slice(0, 10);
		let dailyAgg = daily.get(date);
		if (!dailyAgg) {
			dailyAgg = { ...emptyAggregate(date, date), date };
			daily.set(date, dailyAgg);
		}
		addToAggregate(dailyAgg, row);
	}

	totals.costCompleteness = completeness(totals);
	totals.estimatedCostUsd =
		totals.costCompleteness === "complete" ? totals.knownSubtotalUsd : null;
	const dailyRunRateUsd =
		totals.costCompleteness === "complete" && params.days > 0
			? totals.billableCostUsd / params.days
			: null;
	const dataQuality = buildDataQuality(params.rows);
	return {
		totals,
		billing: {
			pricingVersion: USAGE_PRICING_VERSION,
			attributionVersion: USAGE_ATTRIBUTION_VERSION,
			dailyRunRateUsd,
			projectedMonthlyCostUsd:
				dailyRunRateUsd === null ? null : dailyRunRateUsd * 30,
			// An empty ledger is not invoice-ready: with no rows there is nothing to
			// attest, and billing a $0 invoice off a silently-broken ingestion
			// pipeline is the worst possible outcome of this whole surface.
			invoiceReady:
				totals.costCompleteness === "complete" &&
				dataQuality.rowCount > 0 &&
				dataQuality.level !== "critical" &&
				totals.quarantinedTokens === 0,
			invoiceReadyTokenShare:
				totals.totalTokens > 0
					? totals.invoiceReadyTokens / totals.totalTokens
					: null,
			quarantinedTokenShare:
				totals.totalTokens > 0
					? totals.quarantinedTokens / totals.totalTokens
					: null,
			quarantinedCostShare:
				totals.knownSubtotalUsd > 0
					? totals.quarantinedCostUsd / totals.knownSubtotalUsd
					: null,
			unattributedShare:
				totals.knownSubtotalUsd > 0
					? totals.unattributedCostUsd / totals.knownSubtotalUsd
					: null,
		},
		dataQuality,
		byTedi: sorted(byTedi.values()),
		bySource: sorted(bySource.values()),
		byCategory: sorted(byCategory.values()),
		byModel: sorted(byModel.values()),
		byResource: sorted(byResource.values()),
		daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
	};
}

function mergeAggregateGroups<T extends CostAggregate>(groups: T[][]): T[] {
	const merged = new Map<string, T>();
	for (const group of groups) {
		for (const entry of group) {
			const existing = merged.get(entry.key);
			if (!existing) {
				merged.set(entry.key, { ...entry });
				continue;
			}
			existing.reviewedEstimateRowCount += entry.reviewedEstimateRowCount;
			existing.reviewedEstimateTokens += entry.reviewedEstimateTokens;
			existing.reviewedEstimateMicros += entry.reviewedEstimateMicros;
			existing.sourceRetiredRowCount += entry.sourceRetiredRowCount;
			existing.totalInputTokens += entry.totalInputTokens;
			existing.totalOutputTokens += entry.totalOutputTokens;
			existing.totalCacheReadTokens += entry.totalCacheReadTokens;
			existing.totalCacheWriteTokens += entry.totalCacheWriteTokens;
			existing.totalTokens += entry.totalTokens;
			existing.knownSubtotalUsd += entry.knownSubtotalUsd;
			existing.pricedRowCount += entry.pricedRowCount;
			existing.unpricedRowCount += entry.unpricedRowCount;
			existing.unpricedTokens += entry.unpricedTokens;
			existing.costCompleteness = completeness(existing);
			existing.totalCostUsd =
				existing.costCompleteness === "complete"
					? existing.knownSubtotalUsd
					: null;
			existing.billableTokens += entry.billableTokens;
			existing.billableCostUsd += entry.billableCostUsd;
			existing.invoiceReadyTokens += entry.invoiceReadyTokens;
			existing.invoiceReadyCostUsd += entry.invoiceReadyCostUsd;
			existing.quarantinedTokens += entry.quarantinedTokens;
			existing.quarantinedCostUsd += entry.quarantinedCostUsd;
			existing.rowCount += entry.rowCount;
		}
	}
	return sorted(merged.values());
}

/**
 * Merge newest-first ledger chunks without retaining every normalized row in
 * Worker memory. This keeps billing totals independent from the response page
 * size while preserving the same pricing repair and data-quality semantics as
 * `buildCostDrilldown`.
 */
export function mergeCostDrilldowns(params: {
	parts: CostDrilldown[];
	period: CostPeriod;
	days: number;
}): CostDrilldown {
	if (params.parts.length === 0) {
		return buildCostDrilldown({
			rows: [],
			period: params.period,
			days: params.days,
		});
	}

	const totals = params.parts.reduce<CostDrilldown["totals"]>(
		(merged, part) => {
			for (const key of Object.keys(merged) as Array<
				keyof CostDrilldown["totals"]
			>) {
				if (key !== "estimatedCostUsd" && key !== "costCompleteness")
					merged[key] += part.totals[key];
			}
			return merged;
		},
		{
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 0,
			estimatedCostUsd: null,
			knownSubtotalUsd: 0,
			reviewedEstimateRowCount: 0,
			reviewedEstimateTokens: 0,
			reviewedEstimateMicros: 0,
			sourceRetiredRowCount: 0,
			pricedRowCount: 0,
			unpricedRowCount: 0,
			unpricedTokens: 0,
			costCompleteness: "unknown",
			billableTokens: 0,
			billableCostUsd: 0,
			invoiceReadyTokens: 0,
			invoiceReadyCostUsd: 0,
			quarantinedTokens: 0,
			quarantinedCostUsd: 0,
			nonBillableCostUsd: 0,
			unattributedCostUsd: 0,
		},
	);

	const dataQuality = mergeDataQuality(
		params.parts.map((part) => part.dataQuality),
		totals,
	);
	if (dataQuality === null) {
		return buildCostDrilldown({
			rows: [],
			period: params.period,
			days: params.days,
		});
	}

	totals.costCompleteness = completeness(totals);
	totals.estimatedCostUsd =
		totals.costCompleteness === "complete" ? totals.knownSubtotalUsd : null;
	const dailyRunRateUsd =
		totals.costCompleteness === "complete" && params.days > 0
			? totals.billableCostUsd / params.days
			: null;
	return {
		totals,
		billing: {
			pricingVersion: USAGE_PRICING_VERSION,
			attributionVersion: USAGE_ATTRIBUTION_VERSION,
			dailyRunRateUsd,
			projectedMonthlyCostUsd:
				dailyRunRateUsd === null ? null : dailyRunRateUsd * 30,
			invoiceReady:
				totals.costCompleteness === "complete" &&
				dataQuality.level !== "critical" &&
				totals.quarantinedTokens === 0,
			invoiceReadyTokenShare: share(
				totals.invoiceReadyTokens,
				totals.totalTokens,
			),
			quarantinedTokenShare: share(
				totals.quarantinedTokens,
				totals.totalTokens,
			),
			quarantinedCostShare: share(
				totals.quarantinedCostUsd,
				totals.knownSubtotalUsd,
			),
			unattributedShare: share(
				totals.unattributedCostUsd,
				totals.knownSubtotalUsd,
			),
		},
		dataQuality,
		byTedi: mergeAggregateGroups(params.parts.map((part) => part.byTedi)),
		bySource: mergeAggregateGroups(params.parts.map((part) => part.bySource)),
		byCategory: mergeAggregateGroups(
			params.parts.map((part) => part.byCategory),
		),
		byModel: mergeAggregateGroups(params.parts.map((part) => part.byModel)),
		byResource: mergeAggregateGroups(
			params.parts.map((part) => part.byResource),
		),
		daily: mergeAggregateGroups(params.parts.map((part) => part.daily)).sort(
			(a, b) => a.date.localeCompare(b.date),
		),
	};
}
