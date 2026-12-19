/** Billing and Cloudflare cost conditions for the platform-health digest. */

import type { getRecentProviderAttributionHealth } from "@tedix/db/queries/billing/provider-attribution-health";
import type { getRecentProviderPricingHealth } from "@tedix/db/queries/billing/provider-pricing-health";
import type {
	listUnreservedTokenCallGroups,
	readUnreservedTokenCallTotals,
} from "@tedix/db/queries/billing/unreserved-token-calls";
import {
	cloudflareCostJumps,
	type CloudflareDailyCost,
} from "@tedix/db/queries/billing/cloudflare-costs";
import type { BillingGatewayReconciliationRow } from "@tedix/db/schema/billing-gateway-reconciliations";
import { hasMaterialGatewayDrift } from "./gateway-reconciliation-threshold";
import {
	type HealthCondition,
	stalenessBucketRank,
	usd,
} from "./health-digest-state";

export function cloudflareCostHealthConditions(
	rows: CloudflareDailyCost[],
	day: string,
): HealthCondition[] {
	return cloudflareCostJumps(rows, day).map((row) => ({
		key: `cloudflare-cost-jump:${row.accountId}:${row.service}`,
		severity: "P2",
		bucketRank: 1,
		detail: `Cloudflare ${row.service} on ${day}: $${(row.costMicros / 1_000_000).toFixed(2)} vs preceding 7-day average $${(row.averageMicros / 1_000_000).toFixed(2)} (>2x and >$10/day)`,
	}));
}

export function billingSettlementHealthConditions(
	health: {
		unsettledReservedSuccessCount: number;
		oldestUnsettledAt: string | null;
		latestSettledAt: string | null;
		quarantined24h: number;
	},
	nowMs: number,
): HealthCondition[] {
	const conditions: HealthCondition[] = [];
	if (health.unsettledReservedSuccessCount > 0 && health.oldestUnsettledAt) {
		const hoursStale =
			(nowMs - new Date(health.oldestUnsettledAt).getTime()) / (60 * 60 * 1000);
		if (hoursStale >= 1) {
			const rounded = Math.round(hoursStale * 10) / 10;
			conditions.push({
				key: "billing-settlement-dark",
				severity: "P1",
				bucketRank: Math.max(1, stalenessBucketRank(hoursStale)),
				detail: `billing settlement dark ${rounded}h (${health.unsettledReservedSuccessCount} reserved successful Gateway rows pending; latest charge ${health.latestSettledAt ?? "never"})`,
			});
		}
	}
	if (health.quarantined24h > 0) {
		conditions.push({
			key: "billing-settlement-quarantine",
			severity: "P2",
			bucketRank:
				health.quarantined24h >= 100 ? 3 : health.quarantined24h >= 10 ? 2 : 1,
			detail: `${health.quarantined24h} current billing usage row${health.quarantined24h === 1 ? "" : "s"} quarantined in 24h`,
		});
	}
	return conditions;
}
export const GATEWAY_RECONCILIATION_CONDITION_PREFIX = "billing-gateway-";

/** Drift buckets by absolute difference: over $5, $50, $500. */
function driftBucketRank(differenceMicros: number): number {
	const abs = Math.abs(differenceMicros);
	return abs >= 500_000_000 ? 3 : abs >= 50_000_000 ? 2 : 1;
}

/**
 * Billing health conditions from the latest ledger-vs-Gateway reconciliation.
 * Missing charges above the reconciliation threshold alert once per provider-day total.
 * A reconciliation older than two closed days is itself a condition, so
 * a stopped job cannot silently resolve an open drift.
 */
export function gatewayReconciliationHealthConditions(
	rows: BillingGatewayReconciliationRow[],
	nowMs: number,
): HealthCondition[] {
	if (rows.length === 0) return [];
	const day = rows[0]!.day;
	const ageDays = Math.floor(
		(nowMs - Date.parse(`${day}T00:00:00.000Z`)) / (24 * 60 * 60 * 1_000),
	);
	if (ageDays > 2) {
		return [
			{
				key: `${GATEWAY_RECONCILIATION_CONDITION_PREFIX}reconciliation-stale`,
				severity: "P2",
				bucketRank: ageDays > 7 ? 2 : 1,
				detail: `ledger-vs-AI-Gateway reconciliation stale: latest day ${day}`,
			},
		];
	}
	const conditions: HealthCondition[] = [];
	for (const row of rows) {
		const c = row.coverage;
		if (row.model !== "" || !c || !hasMaterialGatewayDrift(row)) continue;
		conditions.push({
			key: `${GATEWAY_RECONCILIATION_CONDITION_PREFIX}drift:${row.provider}`,
			severity: "P2",
			bucketRank: driftBucketRank(c.missingCostMicros),
			detail: `${row.provider} ledger misses on ${day}: ${c.missingCallCount} Gateway calls without charges, gateway estimate ${usd(c.missingCostMicros)} (${c.missingUnpricedCallCount} unpriced)`,
		});
	}
	return conditions;
}

export const PRICING_CONDITION_KEY = "provider-pricing-incomplete";
export const UNRESERVED_CONDITION_KEY = "billing-unreserved-unexplained";

/**
 * Successful token calls in the last 24h with no wallet hold and no declared
 * reason to be free (see `unreserved-token-calls.ts` for the reasons).
 */
export function unreservedTokenCallConditions(
	totals: Awaited<ReturnType<typeof readUnreservedTokenCallTotals>>,
	groups: Awaited<ReturnType<typeof listUnreservedTokenCallGroups>>["groups"],
): HealthCondition[] {
	if (totals.undeclaredCalls === 0) return [];
	const examples = groups
		.filter((group) => !group.declaredFree)
		.slice(0, 3)
		.map((group) =>
			`${group.source} ${group.sessionType} ${group.provider ?? "unknown"} ${group.admission} (${group.calls})`
				.replace(/[\p{Cc}\p{Cf}<>&]/gu, "")
				.slice(0, 160),
		)
		.join("; ");
	return [
		{
			key: UNRESERVED_CONDITION_KEY,
			severity: "P2",
			bucketRank:
				totals.undeclaredCalls >= 1000
					? 3
					: totals.undeclaredCalls >= 100
						? 2
						: 1,
			detail: `${totals.undeclaredCalls} successful token calls in the last 24h have no wallet hold and no declared reason to be free (${totals.declaredFreeCalls} more were declared free). ${examples}. Report unreserved_token_calls has the full breakdown.`,
		},
	];
}

/** Bounded diagnostic text, never raw metadata or high-cardinality alert keys. */
export function providerPricingHealthConditions(
	health: Awaited<ReturnType<typeof getRecentProviderPricingHealth>>,
): HealthCondition[] {
	if (health.affectedRows === 0) return [];
	const display = (value: string | null) =>
		(value ?? "unknown")
			.replace(/[\p{Cc}\p{Cf}]/gu, " ")
			.replace(/[<>&]/g, "")
			.slice(0, 70);
	const examples = health.groups
		.slice(0, 3)
		.map(
			(group) =>
				`${display(group.provider)}/${display(group.model)} gateway=${display(group.gatewayId)} resource=${display(group.providerResource)} deployment=${display(group.deployment)}: ${display(group.reason)} (${group.rowCount})`,
		)
		.join("; ");
	return [
		{
			key: PRICING_CONDITION_KEY,
			severity: "P2",
			bucketRank:
				health.affectedRows >= 100 ? 3 : health.affectedRows >= 10 ? 2 : 1,
			detail: `${health.affectedRows} incomplete provider pricing observations in the last 24h (${health.missingRateRows} missing rate, ${health.affectedRows - health.missingRateRows} other evidence gaps; ${health.unattributedRows} unattributed, ${health.unreservedRows} unreserved). ${examples}${health.omittedGroupCount ? `; ${health.omittedGroupCount} additional groups outside the query examples` : ""}. Resolution means no recent incomplete observations, not historical repair or charging.`,
		},
	];
}
export const ATTRIBUTION_CONDITION_KEYS = [
	"provider-attribution-unproven",
	"expired-reservation-observed-unsettled",
] as const;

export function providerAttributionHealthConditions(
	health: Awaited<ReturnType<typeof getRecentProviderAttributionHealth>>,
): HealthCondition[] {
	const conditions: HealthCondition[] = [];
	const coverage = health.unattributedRows + health.relationshipUnprovenRows;
	if (coverage > 0)
		conditions.push({
			key: ATTRIBUTION_CONDITION_KEYS[0],
			severity: "P2",
			bucketRank: coverage >= 100 ? 3 : coverage >= 10 ? 2 : 1,
			detail: `Recent Gateway token observations: ${health.unattributedRows} rows (${health.unattributedTokens} observed tokens) have unproven organization ownership; ${health.relationshipUnprovenRows} rows have unproven receipt relationships. These facets may overlap; account observations are not tenant liability or historical repair.`,
		});
	const pending = health.expiredObservedRows - health.expiredSettledRows;
	if (pending > 0)
		conditions.push({
			key: ATTRIBUTION_CONDITION_KEYS[1],
			severity: "P2",
			bucketRank: pending >= 100 ? 3 : pending >= 10 ? 2 : 1,
			detail: `Recent positive successful token observations linked to expired reservations: ${health.expiredObservedRows} rows across ${health.expiredReservations} reservations; ${health.expiredSettledRows} have matching settlement receipts, ${health.expiredHeldRows} are held, ${health.expiredUnresolvedRows} unresolved, remainder has unproven receipt relationships. Expiry is not non-consumption; valid late charges take precedence over historical holds. This is observed coverage, not unpaid customer charges.`,
		});
	return conditions;
}
