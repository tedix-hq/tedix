import { sql } from "drizzle-orm";
import { tediCallCosts } from "../../schema-pg/tables/tedis";
import {
	providerCostEvidenceProjection,
	reviewedCostMicros,
	sourceRetiredProjection,
} from "./effective-call-costs";

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function requireDay(day: string, label: string): string {
	if (!DAY_PATTERN.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)))
		throw new Error(`${label} must be a UTC day (YYYY-MM-DD)`);
	return day;
}

/** The UTC day `days` after `day` (negative for earlier), as `YYYY-MM-DD`. */
export function shiftUtcDay(day: string, days: number): string {
	const shifted = new Date(`${requireDay(day, "day")}T00:00:00Z`);
	shifted.setUTCDate(shifted.getUTCDate() + days);
	return shifted.toISOString().slice(0, 10);
}

/**
 * Same attestation rule the ledger normalizer applies per row: a reviewed
 * provider estimate wins; otherwise only an `ok`, non-unknown, finite,
 * non-negative persisted estimate is a known cost. NULL means unpriced.
 */
const effectiveKnownCostUsd = sql<number | null>`CASE
	WHEN ${providerCostEvidenceProjection} IS NOT NULL THEN ${reviewedCostMicros} / 1000000.0
	WHEN ${tediCallCosts.dataQuality} = 'ok' AND ${tediCallCosts.costBasis} != 'unknown'
		AND ${tediCallCosts.estimatedCostUsd} >= 0
		AND ${tediCallCosts.estimatedCostUsd} <= 1.7976931348623157e308
		THEN ${tediCallCosts.estimatedCostUsd}
	END`;
const latestCallKey = sql`max(${tediCallCosts.snapshotAt} || chr(31) || ${tediCallCosts.id})`;

/** The rollup grain: one row per distinct combination of these call columns. */
export const ROLLUP_GRAIN = [
	tediCallCosts.tediId,
	tediCallCosts.sessionType,
	tediCallCosts.source,
	tediCallCosts.model,
	tediCallCosts.provider,
	tediCallCosts.providerResource,
	tediCallCosts.providerBaseUrl,
	tediCallCosts.deployment,
	tediCallCosts.costBasis,
	tediCallCosts.success,
];

/**
 * Grain columns and counters folded from the effective call-cost relation,
 * in `billing_cost_rollups` column order. Shared by the nightly rebuild and
 * the read-time fold of days without a fresh rollup.
 */
export function rollupGrainFields() {
	return {
		tediId: tediCallCosts.tediId,
		sessionType: tediCallCosts.sessionType,
		source: tediCallCosts.source,
		model: tediCallCosts.model,
		provider: tediCallCosts.provider,
		providerResource: tediCallCosts.providerResource,
		providerBaseUrl: tediCallCosts.providerBaseUrl,
		deployment: tediCallCosts.deployment,
		costBasis: tediCallCosts.costBasis,
		success: tediCallCosts.success,
		inputTokens: sql<number>`sum(${tediCallCosts.inputTokens})`.as(
			"input_tokens",
		),
		outputTokens: sql<number>`sum(${tediCallCosts.outputTokens})`.as(
			"output_tokens",
		),
		cacheReadTokens: sql<number>`sum(${tediCallCosts.cacheReadTokens})`.as(
			"cache_read_tokens",
		),
		cacheWriteTokens: sql<number>`sum(${tediCallCosts.cacheWriteTokens})`.as(
			"cache_write_tokens",
		),
		totalTokens: sql<number>`sum(${tediCallCosts.totalTokens})`.as(
			"total_tokens",
		),
		estimatedCostUsd:
			sql<number>`coalesce(sum(${effectiveKnownCostUsd}), 0.0)`.as(
				"estimated_cost_usd",
			),
		callCount: sql<number>`count(*)`.as("call_count"),
		pricedCallCount: sql<number>`count(${effectiveKnownCostUsd})`.as(
			"priced_call_count",
		),
		unpricedTokens:
			sql<number>`sum(CASE WHEN ${effectiveKnownCostUsd} IS NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END)`.as(
				"unpriced_tokens",
			),
		reviewedCallCount: sql<number>`count(${providerCostEvidenceProjection})`.as(
			"reviewed_call_count",
		),
		reviewedTokens:
			sql<number>`sum(CASE WHEN ${providerCostEvidenceProjection} IS NULL THEN 0 ELSE ${tediCallCosts.totalTokens} END)`.as(
				"reviewed_tokens",
			),
		reviewedCostMicros:
			sql<number>`sum(CASE WHEN ${providerCostEvidenceProjection} IS NULL THEN 0 ELSE ${reviewedCostMicros} END)`.as(
				"reviewed_cost_micros",
			),
		retiredCallCount: sql<number>`sum(${sourceRetiredProjection})`.as(
			"retired_call_count",
		),
		latestSnapshotAt: sql<string>`max(${tediCallCosts.snapshotAt})`.as(
			"latest_snapshot_at",
		),
		latestCallId:
			sql<string>`substr(${latestCallKey}, length(max(${tediCallCosts.snapshotAt})) + 2)`.as(
				"latest_call_id",
			),
	};
}
