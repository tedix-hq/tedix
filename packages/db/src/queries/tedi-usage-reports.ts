import { coreTable } from "../core-store/client";
import {
	effectiveCallCostsRelation,
	effectiveCostKnown,
	effectiveCostUsd,
	reviewedCostMicros,
	sourceRetiredProjection,
} from "./billing/provider-cost-evidence";
import {
	reviewedProviderCostSummary as costSummary,
	type ReviewedProviderCostSummary as CostSummary,
} from "@tedix/api-contract/schemas/cost-provenance";
import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type TediCallCost,
	tediCallCosts as schemaTediCallCosts,
} from "../schema/tedi-usage";

export interface CallCostTotals extends CostSummary {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	callCount: number;
}

/**
 * Sum token/cost totals for a tedi over an optional window.
 *
 * Rows with `dataQuality !== 'ok'` are excluded from `estimatedCostUsd` (their
 * cost is not trustworthy) but still counted in `callCount` for visibility.
 */
export async function getCallCostTotals(
	db: DbClient,
	tediId: string,
	opts: { from?: string; to?: string } = {},
): Promise<CallCostTotals> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];
	if (opts.from) conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	if (opts.to) conditions.push(lte(tediCallCosts.snapshotAt, opts.to));

	const rows = await db
		.select({
			inputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.inputTokens}), 0)`,
			outputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.outputTokens}), 0)`,
			cacheReadTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheReadTokens}), 0)`,
			cacheWriteTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheWriteTokens}), 0)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
			reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
			reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
			sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
			knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
			pricedRowCount: sql<number>`SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedRowCount: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedTokens: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${tediCallCosts.totalTokens} ELSE 0 END)`,
			callCount: sql<number>`COUNT(*)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(and(...conditions));

	const row = rows[0];
	return {
		inputTokens: Number(row?.inputTokens ?? 0),
		outputTokens: Number(row?.outputTokens ?? 0),
		cacheReadTokens: Number(row?.cacheReadTokens ?? 0),
		cacheWriteTokens: Number(row?.cacheWriteTokens ?? 0),
		totalTokens: Number(row?.totalTokens ?? 0),
		...costSummary({
			knownSubtotalUsd: Number(row?.knownSubtotalUsd ?? 0),
			reviewedEstimateRowCount: Number(row?.reviewedEstimateRowCount ?? 0),
			reviewedEstimateTokens: Number(row?.reviewedEstimateTokens ?? 0),
			reviewedEstimateMicros: Number(row?.reviewedEstimateMicros ?? 0),
			sourceRetiredRowCount: Number(row?.sourceRetiredRowCount ?? 0),
			pricedRowCount: Number(row?.pricedRowCount ?? 0),
			unpricedRowCount: Number(row?.unpricedRowCount ?? 0),
			unpricedTokens: Number(row?.unpricedTokens ?? 0),
		}),
		estimatedCostUsd:
			Number(row?.pricedRowCount ?? 0) > 0 &&
			Number(row?.unpricedRowCount ?? 0) === 0
				? Number(row?.knownSubtotalUsd ?? 0)
				: null,
		callCount: Number(row?.callCount ?? 0),
	};
}

export interface CallCostModelBreakdown extends CostSummary {
	model: string;
	provider: string | null;
	providerResource: string | null;
	deployment: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	rowCount: number;
	sessionCount: number;
}

export interface CallCostSourceBreakdown extends CostSummary {
	source: string;
	sessionType: string;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalTokens: number;
	totalCostUsd: number | null;
	rowCount: number;
}

export interface CallCostCallerBreakdown extends CostSummary {
	caller: string;
	/** True when neither a person nor a schedule started these calls. */
	background: boolean;
	totalTokens: number;
	totalCostUsd: number | null;
	callCount: number;
}

/**
 * Callers a person or a schedule starts. Every other caller is background work
 * the platform started on its own: wakes, observers, memory and ranking calls.
 */
const FOREGROUND_CALLERS = new Set(["operator", "delegated-work", "schedule"]);

/**
 * Per-model, per-source and per-caller breakdown of a tedi's calls, aggregated
 * in SQL over the same window and cost rules as `getCallCostTotals`, so each
 * breakdown adds up to the totals however many rows the window holds.
 *
 * The gateway stores every ordinary inference as source `operator`, so a person's
 * chat, a Home delegation and a commitment wake look the same there. The caller
 * tells them apart from the run id (`<tedi>:<surface>:<turn key>`) and work item.
 */
export async function getCallCostBreakdowns(
	db: DbClient,
	tediId: string,
	opts: { from?: string; to?: string; model?: string } = {},
): Promise<{
	models: CallCostModelBreakdown[];
	sources: CallCostSourceBreakdown[];
	callers: CallCostCallerBreakdown[];
}> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];
	if (opts.from) conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	if (opts.to) conditions.push(lte(tediCallCosts.snapshotAt, opts.to));
	if (opts.model) conditions.push(eq(tediCallCosts.model, opts.model));

	const aggregates = {
		inputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.inputTokens}), 0)`,
		outputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.outputTokens}), 0)`,
		cacheReadTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheReadTokens}), 0)`,
		cacheWriteTokens: sql<number>`COALESCE(SUM(${tediCallCosts.cacheWriteTokens}), 0)`,
		totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
		reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
		reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
		reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
		sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
		knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
		pricedRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END), 0)`,
		unpricedRowCount: sql<number>`COALESCE(SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END), 0)`,
		unpricedTokens: sql<number>`COALESCE(SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
		rowCount: sql<number>`COUNT(*)`,
	};
	const summarize = (row: {
		reviewedEstimateRowCount: number;
		reviewedEstimateTokens: number;
		reviewedEstimateMicros: number;
		sourceRetiredRowCount: number;
		knownSubtotalUsd: number;
		pricedRowCount: number;
		unpricedRowCount: number;
		unpricedTokens: number;
	}) => {
		const summary = costSummary({
			knownSubtotalUsd: Number(row.knownSubtotalUsd),
			reviewedEstimateRowCount: Number(row.reviewedEstimateRowCount),
			reviewedEstimateTokens: Number(row.reviewedEstimateTokens),
			reviewedEstimateMicros: Number(row.reviewedEstimateMicros),
			sourceRetiredRowCount: Number(row.sourceRetiredRowCount),
			pricedRowCount: Number(row.pricedRowCount),
			unpricedRowCount: Number(row.unpricedRowCount),
			unpricedTokens: Number(row.unpricedTokens),
		});
		return {
			summary,
			cost:
				Number(row.pricedRowCount) > 0 && Number(row.unpricedRowCount) === 0
					? Number(row.knownSubtotalUsd)
					: null,
		};
	};

	const providerResource = sql<
		string | null
	>`COALESCE(${tediCallCosts.providerResource}, ${tediCallCosts.providerBaseUrl})`;
	const caller = sql<string>`CASE
		WHEN ${tediCallCosts.source} LIKE 'provider-response:%' THEN substr(${tediCallCosts.source}, 19)
		WHEN ${tediCallCosts.sessionType} = 'tedi_observer' THEN 'observer'
		WHEN ${tediCallCosts.source} = 'ai-gateway-log:automation' THEN 'schedule'
		WHEN ${tediCallCosts.runId} LIKE '%:mcp:commitments_%' THEN 'wake:commitments'
		WHEN ${tediCallCosts.workItemId} LIKE 'system:%' THEN 'system'
		WHEN ${tediCallCosts.workItemId} IS NOT NULL AND ${tediCallCosts.runId} LIKE '%:mcp:%' THEN 'delegated-work'
		ELSE 'operator' END`;
	const [modelRows, sourceRows, callerRows] = await db.batch([
		db
			.select({
				model: tediCallCosts.model,
				provider: tediCallCosts.provider,
				providerResource: sql<
					string | null
				>`MAX(${tediCallCosts.providerResource})`,
				deployment: sql<string | null>`MAX(${tediCallCosts.deployment})`,
				sessionCount: sql<number>`COALESCE(MAX(${tediCallCosts.sessionCount}), 0)`,
				...aggregates,
			})
			.from(effectiveCallCostsRelation(undefined, db))
			.where(and(...conditions))
			.groupBy(tediCallCosts.provider, providerResource, tediCallCosts.model),
		db
			.select({
				source: tediCallCosts.source,
				sessionType: tediCallCosts.sessionType,
				...aggregates,
			})
			.from(effectiveCallCostsRelation(undefined, db))
			.where(and(...conditions))
			.groupBy(tediCallCosts.source, tediCallCosts.sessionType),
		db
			.select({ caller, ...aggregates })
			.from(effectiveCallCostsRelation(undefined, db))
			.where(and(...conditions))
			.groupBy(caller),
	]);

	const models = modelRows.map((row) => {
		const { summary, cost } = summarize(row);
		return {
			model: row.model,
			provider: row.provider ?? null,
			providerResource: row.providerResource ?? null,
			deployment: row.deployment ?? null,
			inputTokens: Number(row.inputTokens),
			outputTokens: Number(row.outputTokens),
			cacheReadTokens: Number(row.cacheReadTokens),
			cacheWriteTokens: Number(row.cacheWriteTokens),
			totalTokens: Number(row.totalTokens),
			...summary,
			estimatedCostUsd: cost,
			rowCount: Number(row.rowCount),
			sessionCount: Number(row.sessionCount),
		};
	});
	const sources = sourceRows.map((row) => {
		const { summary, cost } = summarize(row);
		return {
			source: row.source,
			sessionType: row.sessionType,
			totalInputTokens: Number(row.inputTokens),
			totalOutputTokens: Number(row.outputTokens),
			totalCacheReadTokens: Number(row.cacheReadTokens),
			totalCacheWriteTokens: Number(row.cacheWriteTokens),
			totalTokens: Number(row.totalTokens),
			...summary,
			totalCostUsd: cost,
			rowCount: Number(row.rowCount),
		};
	});
	const callers = callerRows.map((row) => {
		const { summary, cost } = summarize(row);
		return {
			caller: row.caller,
			background: !FOREGROUND_CALLERS.has(row.caller),
			totalTokens: Number(row.totalTokens),
			...summary,
			totalCostUsd: cost,
			callCount: Number(row.rowCount),
		};
	});
	const byKnownCost = (a: CostSummary, b: CostSummary) =>
		b.knownSubtotalUsd - a.knownSubtotalUsd;
	return {
		models: models.sort(byKnownCost),
		sources: sources.sort(byKnownCost),
		callers: callers.sort((a, b) => b.callCount - a.callCount),
	};
}

export interface CallCostHistoryBucket extends CostSummary {
	/** ISO date (YYYY-MM-DD) the bucket covers */
	date: string;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	estimatedCostUsd: number | null;
	callCount: number;
}

/**
 * Daily-bucketed token/cost history for a tedi over an optional window.
 * Only a `daily` bucket is currently supported (matches the read-side
 * OS usage series); the `bucket` param is reserved for future granularities.
 */
export async function getCallCostHistory(
	db: DbClient,
	tediId: string,
	opts: { from?: string; to?: string; bucket?: "daily" } = {},
): Promise<CallCostHistoryBucket[]> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const conditions = [eq(tediCallCosts.tediId, tediId)];
	if (opts.from) conditions.push(gte(tediCallCosts.snapshotAt, opts.from));
	if (opts.to) conditions.push(lte(tediCallCosts.snapshotAt, opts.to));

	const dateBucket = sql<string>`substr(${tediCallCosts.snapshotAt}, 1, 10)`;

	const rows = await db
		.select({
			date: dateBucket,
			inputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.inputTokens}), 0)`,
			outputTokens: sql<number>`COALESCE(SUM(${tediCallCosts.outputTokens}), 0)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			reviewedEstimateRowCount: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
			reviewedEstimateTokens: sql<number>`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END), 0)`,
			reviewedEstimateMicros: sql<number>`COALESCE(SUM(${reviewedCostMicros}), 0)`,
			sourceRetiredRowCount: sql<number>`COALESCE(SUM(${sourceRetiredProjection}), 0)`,
			knownSubtotalUsd: sql<number>`COALESCE(SUM(CASE WHEN ${effectiveCostKnown} THEN ${effectiveCostUsd} ELSE 0 END), 0)`,
			pricedRowCount: sql<number>`SUM(CASE WHEN ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedRowCount: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN 1 ELSE 0 END)`,
			unpricedTokens: sql<number>`SUM(CASE WHEN NOT ${effectiveCostKnown} THEN ${tediCallCosts.totalTokens} ELSE 0 END)`,
			callCount: sql<number>`COUNT(*)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(and(...conditions))
		.groupBy(dateBucket)
		.orderBy(dateBucket);

	return rows.map((row) => ({
		date: row.date,
		inputTokens: Number(row.inputTokens ?? 0),
		outputTokens: Number(row.outputTokens ?? 0),
		totalTokens: Number(row.totalTokens ?? 0),
		...costSummary({
			knownSubtotalUsd: Number(row.knownSubtotalUsd ?? 0),
			reviewedEstimateRowCount: Number(row.reviewedEstimateRowCount ?? 0),
			reviewedEstimateTokens: Number(row.reviewedEstimateTokens ?? 0),
			reviewedEstimateMicros: Number(row.reviewedEstimateMicros ?? 0),
			sourceRetiredRowCount: Number(row.sourceRetiredRowCount ?? 0),
			pricedRowCount: Number(row.pricedRowCount ?? 0),
			unpricedRowCount: Number(row.unpricedRowCount ?? 0),
			unpricedTokens: Number(row.unpricedTokens ?? 0),
		}),
		estimatedCostUsd:
			Number(row.pricedRowCount ?? 0) > 0 &&
			Number(row.unpricedRowCount ?? 0) === 0
				? Number(row.knownSubtotalUsd ?? 0)
				: null,
		callCount: Number(row.callCount ?? 0),
	}));
}

/**
 * One raw provenance-discriminating group of the org's call-cost ledger.
 *
 * The classification itself deliberately does NOT happen in SQL. The contract
 * owns exactly one classifier (`ledgerRowProvenance` in
 * `@tedix/api-contract/schemas/cost-provenance`), and a second copy expressed
 * as a CASE expression would drift from it silently. So this returns the four
 * columns that discriminate — provider, data quality, whether a price landed,
 * whether tokens were spent — and the caller runs the one classifier over them.
 */
export interface OrgCallCostProvenanceGroup {
	provider: string | null;
	costBasis: TediCallCost["costBasis"];
	dataQuality: "ok" | "quarantined_no_pricing" | "quarantined_failed";
	sessionType: "tedi" | "tedi_observer" | "kernel" | "unattributed";
	/** 1 when an explicit stored amount exists, including zero. */
	hasCost: number;
	/** 1 when the row recorded any tokens. */
	hasTokens: number;
	rowCount: number;
	totalTokens: number;
	costUsd: number;
}

/**
 * Group the org's ledger over a window by everything provenance depends on.
 *
 * Cardinality is bounded by providers x 3 quality values x 4 session types x 4
 * boolean pairs, so this stays a small aggregate read rather than a row scan.
 * `org_id` is required: rows with a NULL organization (the only rows the
 * `require_org_id_for_attributed_calls` trigger lets through unattached) are
 * structurally invisible to this read, which is why the contract reports
 * unattributed cost as a floor and never as a total.
 */
export async function getOrgCallCostProvenanceGroups(
	db: DbClient,
	organizationId: string,
	fromIso: string,
	window?: { to: string; provider: string },
): Promise<OrgCallCostProvenanceGroup[]> {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	const hasCost = sql<number>`CASE WHEN ${tediCallCosts.estimatedCostUsd} IS NOT NULL AND ${tediCallCosts.estimatedCostUsd} >= 0 AND ${tediCallCosts.costBasis} != 'unknown' THEN 1 ELSE 0 END`;
	const hasTokens = sql<number>`CASE WHEN ${tediCallCosts.totalTokens} > 0 THEN 1 ELSE 0 END`;
	const rows = await db
		.select({
			provider: tediCallCosts.provider,
			costBasis: tediCallCosts.costBasis,
			dataQuality: tediCallCosts.dataQuality,
			sessionType: tediCallCosts.sessionType,
			hasCost,
			hasTokens,
			rowCount: sql<number>`COUNT(*)`,
			totalTokens: sql<number>`COALESCE(SUM(${tediCallCosts.totalTokens}), 0)`,
			costUsd: sql<number>`COALESCE(SUM(CASE WHEN ${hasCost} = 1 THEN ${tediCallCosts.estimatedCostUsd} ELSE 0 END), 0)`,
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(
			and(
				eq(tediCallCosts.orgId, organizationId),
				gte(tediCallCosts.snapshotAt, fromIso),
				window
					? and(
							lt(tediCallCosts.snapshotAt, window.to),
							eq(tediCallCosts.provider, window.provider),
						)
					: undefined,
			),
		)
		.groupBy(
			tediCallCosts.provider,
			tediCallCosts.costBasis,
			tediCallCosts.dataQuality,
			tediCallCosts.sessionType,
			hasCost,
			hasTokens,
		);
	return rows.map((row) => ({
		provider: row.provider ?? null,
		costBasis: row.costBasis,
		dataQuality: row.dataQuality,
		sessionType: row.sessionType,
		hasCost: Number(row.hasCost ?? 0),
		hasTokens: Number(row.hasTokens ?? 0),
		rowCount: Number(row.rowCount ?? 0),
		totalTokens: Number(row.totalTokens ?? 0),
		costUsd: Number(row.costUsd ?? 0),
	}));
}
