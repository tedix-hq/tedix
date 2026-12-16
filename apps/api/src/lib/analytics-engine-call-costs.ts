/**
 * Analytics Engine mirror of `tedi_call_costs` for platform cost views.
 *
 * The D1 ledger stays the exact billing/admission record — billing, settlement,
 * org-scoped views, and the Vertex dispatch gates keep reading it. Every
 * `insertCallCosts` writer also emits one datapoint per inserted row, and the
 * platform spend-rate reads below aggregate those points so dashboards and
 * anomaly checks stop scanning the ledger table.
 *
 * Datapoint slot layout lives in `@tedix/api-contract/schemas/call-cost-analytics`.
 * AE samples at volume — every aggregation multiplies by `_sample_interval`.
 * Points are keyed by WRITE time (`timestamp`), which trails `snapshot_at` by
 * at most one ingestion tick — irrelevant at the daily-window granularity these
 * readers use.
 */

import {
	CALL_COST_ANALYTICS_BLOB,
	CALL_COST_ANALYTICS_DOUBLE,
	CALL_COST_ANALYTICS_EVENT,
	buildCallCostAnalyticsDataPoint,
	mergeCallCostAnalyticsEvents,
	type CallCostAnalyticsEvent,
} from "@tedix/api-contract/schemas/call-cost-analytics";
import type { ProviderSpendWindowTotals } from "@tedix/db/queries/tedi-usage";
import type { DailySpendRate } from "@tedix/db/queries/tedi-usage-spend";
import { escapeSql, queryAE, toAEDatetime } from "./analytics-engine-query";

const B = CALL_COST_ANALYTICS_BLOB;
const D = CALL_COST_ANALYTICS_DOUBLE;

/**
 * Fail-open emit of the ledger rows as merged datapoints. Pass ONLY rows that
 * were actually inserted (`insertCallCosts` return) — the gateway-log dedupe
 * that keeps `tedi_call_costs` idempotent is what keeps this mirror idempotent
 * too. Analytics Engine throws once an invocation has written 250 points, so
 * rows with identical dimensions share one weighted point (`calls`). Telemetry
 * must never fail the ledger path: failed points are warned once and dropped.
 */
export function emitCallCostDataPoints(
	sink: Pick<AnalyticsEngineDataset, "writeDataPoint"> | undefined,
	events: readonly CallCostAnalyticsEvent[],
): void {
	if (!sink || events.length === 0) return;
	const dropped: CallCostAnalyticsEvent[] = [];
	let exception = "";
	for (const event of mergeCallCostAnalyticsEvents(events)) {
		try {
			sink.writeDataPoint(buildCallCostAnalyticsDataPoint(event));
		} catch (error) {
			dropped.push(event);
			exception ||= error instanceof Error ? error.message : String(error);
		}
	}
	if (dropped.length > 0)
		console.warn("call-cost analytics datapoint dropped", {
			points: dropped.length,
			calls: dropped.reduce((sum, event) => sum + (event.calls ?? 1), 0),
			models: [
				...new Set(
					dropped.map(
						(event) => `${event.provider ?? ""}/${event.model ?? ""}`,
					),
				),
			].slice(0, 10),
			exception: exception.slice(0, 200),
		});
}

function tediFilter(tediId: string | null): string {
	return tediId ? `AND ${B.tediId} = '${escapeSql(tediId)}'` : "";
}

/** `dataQuality = 'ok' AND priced` — the ledger's effective-cost-known shape. */
const COST_KNOWN = `(${B.dataQuality} = 'ok' AND ${D.priced} = 1)`;

/** Sampled ledger rows behind a point; pre-`calls` points stand for one row. */
const CALLS = `(_sample_interval * IF(${D.calls} > 0, ${D.calls}, 1.0))`;

/**
 * AE equivalent of `getDailySpendRate`: current-window spend, per-model
 * breakdown, and a trailing 7-day baseline over the same dimensions. Reviewed
 * provider-evidence fields are reported as zero — datapoints record
 * ingestion-time cost and are never rewritten by later review.
 */
export async function getCallCostSpendRate(
	env: CloudflareEnv,
	params: { tediId: string | null; lookbackDays?: number },
): Promise<DailySpendRate> {
	const lookbackDays = params.lookbackDays ?? 1;
	const now = new Date();
	const windowStart = new Date(
		now.getTime() - lookbackDays * 24 * 60 * 60 * 1000,
	);
	const baselineStart = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
	const dataset = env.ANALYTICS_ENGINE_DATASET;
	const scope = `WHERE ${B.eventType} = '${CALL_COST_ANALYTICS_EVENT}' ${tediFilter(params.tediId)}`;

	const [windowResult, baselineResult] = await Promise.all([
		queryAE<{
			model: string;
			calls: number;
			unpricedCalls: number;
			cost: number;
			quarantinedCost: number;
			quarantinedCalls: number;
		}>(
			env,
			`SELECT
				${B.model} AS model,
				SUM(${CALLS}) AS calls,
				SUM(IF(NOT ${COST_KNOWN}, ${CALLS}, 0.0)) AS unpricedCalls,
				SUM(IF(${COST_KNOWN}, _sample_interval * ${D.costUsd}, 0.0)) AS cost,
				SUM(IF(${B.dataQuality} != 'ok', _sample_interval * ${D.costUsd}, 0.0)) AS quarantinedCost,
				SUM(IF(${B.dataQuality} != 'ok', ${CALLS}, 0.0)) AS quarantinedCalls
			FROM ${dataset}
			${scope}
				AND timestamp >= toDateTime('${escapeSql(toAEDatetime(windowStart.toISOString()))}')
			GROUP BY ${B.model}`,
		),
		queryAE<{
			unpricedCalls: number;
			cost: number;
		}>(
			env,
			`SELECT
				SUM(IF(NOT ${COST_KNOWN}, ${CALLS}, 0.0)) AS unpricedCalls,
				SUM(IF(${COST_KNOWN}, _sample_interval * ${D.costUsd}, 0.0)) AS cost
			FROM ${dataset}
			${scope}
				AND timestamp >= toDateTime('${escapeSql(toAEDatetime(baselineStart.toISOString()))}')
				AND timestamp <= toDateTime('${escapeSql(toAEDatetime(windowStart.toISOString()))}')`,
		),
	]);

	let dailyUsd = 0;
	let unpricedCalls = 0;
	let dailyCalls = 0;
	let quarantinedUsd = 0;
	let quarantinedCalls = 0;
	const models: DailySpendRate["models"] = [];
	for (const row of windowResult.data) {
		const cost = Number(row.cost ?? 0);
		const calls = Number(row.calls ?? 0);
		const unpriced = Number(row.unpricedCalls ?? 0);
		dailyUsd += cost;
		dailyCalls += calls;
		unpricedCalls += unpriced;
		quarantinedUsd += Number(row.quarantinedCost ?? 0);
		quarantinedCalls += Number(row.quarantinedCalls ?? 0);
		models.push({
			reviewedEstimateRowCount: 0,
			reviewedEstimateTokens: 0,
			reviewedEstimateMicros: 0,
			sourceRetiredRowCount: 0,
			model: row.model,
			cost_usd: unpriced > 0 ? null : cost,
			knownSubtotalUsd: cost,
			unpricedCalls: unpriced,
			calls,
		});
	}
	models.sort((a, b) => b.knownSubtotalUsd - a.knownSubtotalUsd);

	const baselineTotal = Number(baselineResult.data[0]?.cost ?? 0);
	const baselineUnpricedCalls = Number(
		baselineResult.data[0]?.unpricedCalls ?? 0,
	);
	const sevenDayAvgDailyUsd =
		baselineUnpricedCalls > 0 ? null : baselineTotal / 7;

	let anomaly_score: 0 | 0.5 | 1 | null =
		unpricedCalls > 0 || baselineUnpricedCalls > 0 ? null : 0;
	if (
		anomaly_score !== null &&
		sevenDayAvgDailyUsd !== null &&
		sevenDayAvgDailyUsd > 0.001
	) {
		if (dailyUsd > 3 * sevenDayAvgDailyUsd) anomaly_score = 1;
		else if (dailyUsd > 2 * sevenDayAvgDailyUsd) anomaly_score = 0.5;
	}

	return {
		asOf: now.toISOString().slice(0, 10),
		reviewedEstimateRowCount: 0,
		reviewedEstimateTokens: 0,
		reviewedEstimateMicros: 0,
		sourceRetiredRowCount: 0,
		daily_usd: unpricedCalls > 0 ? null : dailyUsd,
		knownSubtotalUsd: dailyUsd,
		unpricedCalls,
		baselineUnpricedCalls,
		daily_calls: dailyCalls,
		models,
		sevenDayAvgDailyUsd,
		quarantined_usd: quarantinedUsd,
		quarantined_calls: quarantinedCalls,
		anomaly_score,
	};
}

/**
 * AE equivalent of `getProviderSpendWindowTotals`: windowed totals for one
 * provider. The live Vertex dispatch gates keep reading the exact D1 rows
 * (admission needs real-time correctness, not sampled estimates); this reader
 * serves the platform anomaly check.
 */
export async function getProviderCallCostWindowTotals(
	env: CloudflareEnv,
	params: { provider: string; since: string },
): Promise<ProviderSpendWindowTotals> {
	const dataset = env.ANALYTICS_ENGINE_DATASET;
	const result = await queryAE<{
		callCount: number;
		totalTokens: number;
		knownCostUsd: number;
		quarantinedCalls: number;
	}>(
		env,
		`SELECT
			SUM(${CALLS}) AS callCount,
			SUM(_sample_interval * ${D.totalTokens}) AS totalTokens,
			SUM(IF(${COST_KNOWN}, _sample_interval * ${D.costUsd}, 0.0)) AS knownCostUsd,
			SUM(IF(${B.dataQuality} != 'ok', ${CALLS}, 0.0)) AS quarantinedCalls
		FROM ${dataset}
		WHERE ${B.eventType} = '${CALL_COST_ANALYTICS_EVENT}'
			AND ${B.provider} = '${escapeSql(params.provider)}'
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(params.since))}')`,
	);
	const row = result.data[0];
	return {
		callCount: Number(row?.callCount ?? 0),
		totalTokens: Number(row?.totalTokens ?? 0),
		knownCostUsd: Number(row?.knownCostUsd ?? 0),
		quarantinedCalls: Number(row?.quarantinedCalls ?? 0),
	};
}
