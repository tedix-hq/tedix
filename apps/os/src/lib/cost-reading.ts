import { formatCount, formatUsd } from "@/lib/format";
import type { KernelPricingEvidence } from "@tedix/api-contract/schemas/cost-provenance";
/**
 * What a cost chip is allowed to say.
 *
 * Money next to work is a claim the reader cannot check, so this module makes
 * the claim checkable by refusing to collapse distinct situations into one
 * number. A missing row, a read still in flight, a read the caller may not
 * make, a broken read, an unpriced row, a held-out row and a genuine zero are
 * SEVEN different things, and exactly one of them is "$0.00".
 *
 * The failure this prevents: a cost drilldown reporting
 * `$0 / rowCount 0 / level "ok" / score 1` while ingestion was failing every
 * fetch. Nothing about that was zero; everything about it
 * rendered as zero.
 *
 * Pure and injectable-clock by construction. Every function here is exported
 * and unit-tested; nothing in this module fetches.
 */

import {
	type CostProvenance,
	COST_PROVENANCE_DETAIL,
	ledgerRowProvenance,
	persistedCostAmount,
	provenanceFloor,
} from "@tedix/api-contract/schemas/cost-provenance";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import {
	ABSENT_DETAIL,
	ABSENT_LABEL,
	type AbsentReason,
	type CostFloorReason,
	type CostReading,
	type CostTone,
	FLOOR_DETAIL,
} from "./cost-reading-labels";

export {
	ABSENT_DETAIL,
	ABSENT_LABEL,
	type AbsentReason,
	type CostFloorReason,
	type CostReading,
	type CostTone,
	PROVENANCE_LABEL,
} from "./cost-reading-labels";

export function readingTone(reading: CostReading): CostTone {
	switch (reading.kind) {
		case "pending":
		case "refused":
		case "broken":
			return "unavailable";
		case "absent":
		case "unpriced":
		case "quarantined":
			return "caution";
		case "zero":
		case "priced":
			return reading.provenance === "gateway_reported" ? "known" : "estimate";
	}
}

/** Chip face text. Never returns a bare number without a qualifier when one applies. */
export function readingLabel(reading: CostReading): string {
	switch (reading.kind) {
		case "pending":
			return "Cost loading";
		case "refused":
			return "Cost not visible";
		case "broken":
			return "Cost unavailable";
		case "absent":
			return ABSENT_LABEL[reading.reason];
		case "unpriced":
			return `${formatCount(reading.tokens)} tokens · price unknown`;
		case "quarantined":
			// Null is unavailable; an explicitly recorded zero remains a known amount.
			return reading.costUsd !== null
				? `${formatUsd(reading.costUsd)} quarantined`
				: `${formatCount(reading.tokens)} tokens quarantined · amount unknown`;
		case "zero":
			return formatUsd(0);
		case "priced":
			return reading.partial !== null
				? `${formatUsd(reading.costUsd)}+`
				: formatUsd(reading.costUsd);
	}
}

/** The full explanation, shown as the chip's title and to assistive tech. */
export function readingDetail(reading: CostReading): string {
	switch (reading.kind) {
		case "pending":
			return "The cost read has not returned yet. No amount is known.";
		case "refused":
			return "This principal may not read cost for this workspace. That is an authorization state, not an outage — nothing here is zero.";
		case "broken":
			return `The cost read failed: ${reading.message}. No amount is known; this is not zero spend.`;
		case "absent":
			return ABSENT_DETAIL[reading.reason];
		case "unpriced":
			return `${formatCount(reading.tokens)} tokens were recorded with no resolvable price. The spend is real and its amount is unknown — it is not zero.`;
		case "quarantined":
			return reading.costUsd !== null
				? `${formatUsd(reading.costUsd)} across ${formatCount(reading.tokens)} tokens was held out of spend totals. ${COST_PROVENANCE_DETAIL.quarantined}`
				: `${formatCount(reading.tokens)} tokens were held out of spend totals with no resolvable amount. The held-out value is unknown, not zero. ${COST_PROVENANCE_DETAIL.quarantined}`;
		case "zero":
			return `Rows exist for this window and total nothing. ${COST_PROVENANCE_DETAIL[reading.provenance]}`;
		case "priced": {
			const basis = COST_PROVENANCE_DETAIL[reading.provenance];
			const floor =
				reading.partial === null ? "" : FLOOR_DETAIL[reading.partial];
			return `${basis}${floor}`;
		}
	}
}

/**
 * Map a react-query result onto the three non-data readings, so every chip
 * distinguishes pending, refused and broken identically. Returns null once the
 * query has data and the caller should derive a data reading instead.
 */
export function queryReading(query: {
	isPending: boolean;
	isError: boolean;
	error: unknown;
}): CostReading | null {
	if (query.isPending) return { kind: "pending" };
	if (query.isError) {
		return isAuthorizationError(query.error)
			? { kind: "refused" }
			: {
					kind: "broken",
					message: errorMessage(query.error, "the request failed"),
				};
	}
	return null;
}

/**
 * Derive a reading from an already-landed rollup.
 *
 * The branch order encodes the honesty rules: no rows is an absence before any
 * arithmetic runs; a window with only held-out value reports the quarantine
 * rather than the $0 that remains after removing it; tokens without a price are
 * unpriced, never zero; and a genuine zero is reported only when rows exist,
 * none were held out, and they really do total nothing.
 */
export function rollupReading(input: {
	rowCount: number;
	costUsd: number;
	totalTokens: number;
	quarantinedCostUsd: number | null;
	quarantinedTokens: number;
	quarantinedRowCount: number;
	provenance: CostProvenance | null;
	/** Why the total is a floor, when it is. Null/omitted means it is whole. */
	partial?: CostFloorReason | null;
	/** Absence reason to report when there is nothing at all. */
	emptyReason?: AbsentReason;
}): CostReading {
	if (input.rowCount === 0) {
		return { kind: "absent", reason: input.emptyReason ?? "no_rows" };
	}
	const contributing = input.rowCount - input.quarantinedRowCount;
	if (contributing === 0) {
		return {
			kind: "quarantined",
			tokens: input.quarantinedTokens,
			costUsd: input.quarantinedCostUsd,
		};
	}
	if (input.provenance === null)
		return { kind: "unpriced", tokens: input.totalTokens };
	if (input.costUsd <= 0) {
		return input.partial || input.provenance === "unknown"
			? { kind: "unpriced", tokens: input.totalTokens }
			: { kind: "zero", provenance: input.provenance };
	}
	return {
		kind: "priced",
		costUsd: input.costUsd,
		tokens: input.totalTokens,
		provenance: input.provenance,
		partial: input.partial ?? null,
	};
}

/**
 * Reading for one kernel turn's usage, as the run set already carries it.
 *
 * `HomeRun.usage.costUsd` is produced by `computeCost(...)` over the route
 * planner's token usage (`apps/api/src/rpc/routers/kernel/turn-work.ts`), so it
 * is a pricing-table estimate with certainty — never gateway- or
 * provider-reported. It also covers the PLANNER call only, which is why the
 * conversation chip names what it measures rather than implying a total.
 */
export function kernelUsageReading(
	usages: ReadonlyArray<{
		inputTokens: number | null;
		outputTokens: number | null;
		totalTokens: number | null;
		costUsd: number | null;
		pricing: KernelPricingEvidence | null;
	}>,
): CostReading {
	if (usages.length === 0) {
		return { kind: "absent", reason: "no_rows" };
	}
	let costUsd = 0;
	let tokens = 0;
	let pricedCount = 0;
	for (const usage of usages) {
		if (usage.pricing) {
			costUsd += usage.pricing.knownSubtotalUsd;
			if (["complete", "no_usage"].includes(usage.pricing.costCompleteness))
				pricedCount++;
		} else if (usage.costUsd !== null) {
			costUsd += usage.costUsd;
			pricedCount++;
		}
		tokens +=
			usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
	}
	if (pricedCount === 0 && costUsd === 0) {
		return tokens > 0
			? { kind: "unpriced", tokens }
			: { kind: "absent", reason: "no_rows" };
	}
	if (costUsd <= 0 && pricedCount < usages.length)
		return { kind: "unpriced", tokens };
	if (costUsd <= 0) {
		return { kind: "zero", provenance: "pricing_table_estimate" };
	}
	return {
		kind: "priced",
		costUsd,
		tokens,
		provenance: "pricing_table_estimate",
		// A run whose usage was omitted contributes nothing, so any total over a
		// partially-reported set is a floor rather than the whole turn's cost.
		// Unlike an ingestion gap, this one never fills in later.
		partial: pricedCount < usages.length ? "usage_incomplete" : null,
	};
}

/**
 * Reading for one run, from the per-call ledger rows the runs surfaces already
 * fetch (`tediUsage.getCallCosts`).
 *
 * Uses the ONE contract-owned classifier so a run chip and the Compute surface
 * can never disagree about what a row's basis is. Rows are the tedi's whole
 * window, so the caller filters to `row.runId` first — a run with no matching
 * row has no cost recorded, which is emphatically not a run that cost nothing:
 * per-call attribution is best-effort and the ingestion cycle is 15 minutes.
 */
export function callCostRunReading(
	rows: ReadonlyArray<{
		provider: string | null;
		dataQuality: "ok" | "quarantined_no_pricing" | "quarantined_failed";
		estimatedCostUsd: number | null;
		costBasis:
			| "gateway_reported"
			| "governed_estimate"
			| "legacy_estimate"
			| "unknown";
		totalTokens: number;
	}>,
	options: { emptyReason?: AbsentReason } = {},
): CostReading {
	if (rows.length === 0) {
		return { kind: "absent", reason: options.emptyReason ?? "no_rows" };
	}
	let costUsd = 0;
	let totalTokens = 0;
	let quarantinedCostUsd: number | null = 0;
	let quarantinedTokens = 0;
	let quarantinedRowCount = 0;
	let unpricedRowCount = 0;
	const labels: CostProvenance[] = [];
	for (const row of rows) {
		const provenance = ledgerRowProvenance(row);
		if (provenance === "quarantined") {
			quarantinedRowCount++;
			quarantinedTokens += row.totalTokens;
			const amount = persistedCostAmount(row);
			quarantinedCostUsd =
				quarantinedCostUsd === null || amount === null
					? null
					: quarantinedCostUsd + amount;
			continue;
		}
		if (row.estimatedCostUsd === null || provenance === "unknown")
			unpricedRowCount++;
		else labels.push(provenance);
		costUsd += row.estimatedCostUsd ?? 0;
		totalTokens += row.totalTokens;
	}
	return rollupReading({
		rowCount: rows.length,
		costUsd,
		totalTokens,
		quarantinedCostUsd,
		quarantinedTokens,
		quarantinedRowCount,
		provenance: provenanceFloor(labels),
		partial:
			unpricedRowCount > 0 || quarantinedRowCount > 0
				? "usage_incomplete"
				: null,
		emptyReason: options.emptyReason,
	});
}
