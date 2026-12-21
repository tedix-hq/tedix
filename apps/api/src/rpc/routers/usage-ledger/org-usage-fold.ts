import { reviewedProviderCostSummary } from "@tedix/api-contract/schemas/cost-provenance";
import {
	addCounters,
	emptyCounters,
	type UsageContribution,
	type UsageCounters,
} from "./counters";
import type { NormalizedLedgerRow } from "./normalize";

type UsageAggregate = UsageCounters & {
	totalCostUsd: number | null;
	costCompleteness: "complete" | "partial" | "unknown";
};

/** The aggregate subset organization usage renders; a CostDrilldown fits it. */
interface OrgUsageFold {
	totals: Omit<
		UsageCounters,
		| "totalInputTokens"
		| "totalOutputTokens"
		| "totalCacheReadTokens"
		| "totalCacheWriteTokens"
		| "rowCount"
	> & {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		estimatedCostUsd: number | null;
	};
	byTedi: Array<
		UsageAggregate & { tediId: string; tediName: string; tediSlug: string }
	>;
	bySource: Array<UsageAggregate & { source: string; sessionType: string }>;
	byModel: Array<
		UsageAggregate & {
			model: string;
			provider: string | null;
			providerResource: string | null;
			deployment: string | null;
		}
	>;
	daily: Array<UsageAggregate & { date: string }>;
}

export function ledgerContribution(
	row: NormalizedLedgerRow,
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

function completedAggregate<T extends UsageCounters>(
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

function byKnownCost<T extends UsageCounters>(values: Iterable<T>) {
	return [...values]
		.map(completedAggregate)
		.sort((a, b) => b.knownSubtotalUsd - a.knownSubtotalUsd);
}

/** Fold contributions newest-first, mirroring the per-row ledger drilldown. */
export function foldUsageContributions(
	contributions: UsageContribution[],
): OrgUsageFold {
	const ordered = [...contributions].sort((a, b) =>
		a.latestSnapshotAt === b.latestSnapshotAt
			? a.latestCallId < b.latestCallId
				? 1
				: a.latestCallId > b.latestCallId
					? -1
					: 0
			: a.latestSnapshotAt < b.latestSnapshotAt
				? 1
				: -1,
	);
	const totals = emptyCounters();
	const byTedi = new Map<
		string,
		UsageCounters & { tediId: string; tediName: string; tediSlug: string }
	>();
	const bySource = new Map<
		string,
		UsageCounters & { source: string; sessionType: string }
	>();
	const byModel = new Map<
		string,
		UsageCounters & {
			model: string;
			provider: string | null;
			providerResource: string | null;
			deployment: string | null;
		}
	>();
	const daily = new Map<string, UsageCounters & { date: string }>();
	const add = <T extends UsageCounters>(
		map: Map<string, T>,
		key: string,
		create: () => T,
		contribution: UsageContribution,
	) => {
		let entry = map.get(key);
		if (!entry) {
			entry = create();
			map.set(key, entry);
		}
		addCounters(entry, contribution);
	};

	for (const c of ordered) {
		addCounters(totals, c);
		add(
			byTedi,
			c.tediId,
			() => ({
				...emptyCounters(),
				tediId: c.tediId,
				tediName: c.tediName,
				tediSlug: c.tediSlug,
			}),
			c,
		);
		add(
			bySource,
			`${c.source}::${c.sessionType}`,
			() => ({
				...emptyCounters(),
				source: c.source,
				sessionType: c.sessionType,
			}),
			c,
		);
		add(
			byModel,
			[
				c.provider ?? "unknown",
				c.providerResource ?? c.providerBaseUrl ?? "unknown",
				c.deployment ?? "",
				c.model,
			].join("::"),
			() => ({
				...emptyCounters(),
				model: c.model,
				provider: c.provider,
				providerResource: c.providerResource,
				deployment: c.deployment,
			}),
			c,
		);
		add(daily, c.day, () => ({ ...emptyCounters(), date: c.day }), c);
	}

	const total = completedAggregate(totals);
	return {
		totals: {
			inputTokens: total.totalInputTokens,
			outputTokens: total.totalOutputTokens,
			cacheReadTokens: total.totalCacheReadTokens,
			cacheWriteTokens: total.totalCacheWriteTokens,
			totalTokens: total.totalTokens,
			estimatedCostUsd: total.totalCostUsd,
			knownSubtotalUsd: total.knownSubtotalUsd,
			pricedRowCount: total.pricedRowCount,
			unpricedRowCount: total.unpricedRowCount,
			unpricedTokens: total.unpricedTokens,
			reviewedEstimateRowCount: total.reviewedEstimateRowCount,
			reviewedEstimateTokens: total.reviewedEstimateTokens,
			reviewedEstimateMicros: total.reviewedEstimateMicros,
			sourceRetiredRowCount: total.sourceRetiredRowCount,
		},
		byTedi: byKnownCost(byTedi.values()),
		bySource: byKnownCost(bySource.values()),
		byModel: byKnownCost(byModel.values()),
		daily: [...daily.values()]
			.map(completedAggregate)
			.sort((a, b) => a.date.localeCompare(b.date)),
	};
}

/** Organization usage response sections, from either aggregation path. */
export function projectOrgUsageBreakdowns(usage: OrgUsageFold) {
	const tediBreakdown = usage.byTedi.map((row) => {
		return {
			tediId: row.tediId,
			tediName: row.tediName,
			tediSlug: row.tediSlug,
			totalTokens: row.totalTokens,
			estimatedCostUsd: row.totalCostUsd,
			...reviewedProviderCostSummary(row),
			cacheHitRate:
				row.totalInputTokens > 0
					? row.totalCacheReadTokens / row.totalInputTokens
					: null,
		};
	});
	return {
		totals: {
			totalTokens: usage.totals.totalTokens,
			inputTokens: usage.totals.inputTokens,
			outputTokens: usage.totals.outputTokens,
			cacheReadTokens: usage.totals.cacheReadTokens,
			cacheWriteTokens: usage.totals.cacheWriteTokens,
			estimatedCostUsd: usage.totals.estimatedCostUsd,
			...reviewedProviderCostSummary(usage.totals),
			activeTedis: tediBreakdown.filter(
				(row) => row.tediId !== "unattributed" && row.totalTokens > 0,
			).length,
		},
		daily: usage.daily.map((row) => ({
			date: row.date,
			totalTokens: row.totalTokens,
			estimatedCostUsd: row.totalCostUsd,
			...reviewedProviderCostSummary(row),
			inputTokens: row.totalInputTokens,
			outputTokens: row.totalOutputTokens,
		})),
		tediBreakdown,
		modelBreakdown: usage.byModel.map((row) => ({
			model: row.model,
			provider: row.provider,
			providerResource: row.providerResource,
			deployment: row.deployment,
			totalInputTokens: row.totalInputTokens,
			totalOutputTokens: row.totalOutputTokens,
			totalCacheReadTokens: row.totalCacheReadTokens,
			totalCacheWriteTokens: row.totalCacheWriteTokens,
			totalTokens: row.totalTokens,
			totalCostUsd: row.totalCostUsd,
			...reviewedProviderCostSummary(row),
			snapshotCount: row.rowCount,
		})),
		sourceBreakdown: usage.bySource.map((row) => ({
			source: row.source,
			sessionType: row.sessionType,
			totalInputTokens: row.totalInputTokens,
			totalOutputTokens: row.totalOutputTokens,
			totalCacheReadTokens: row.totalCacheReadTokens,
			totalCacheWriteTokens: row.totalCacheWriteTokens,
			totalTokens: row.totalTokens,
			totalCostUsd: row.totalCostUsd,
			...reviewedProviderCostSummary(row),
			rowCount: row.rowCount,
		})),
	};
}
