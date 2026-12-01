/**
 * Plan usage meters. Each meter measures one kind of usage a customer sees on
 * the Usage and Billing pages — tool runs, background work and storage — and
 * carries an included allowance (a base amount plus an amount per active
 * agent). Usage beyond the allowance draws credits at the plan's rate.
 *
 * A plan version may override any allowance or rate through
 * `metadata.meters.<meterId>`; absent values use these defaults.
 */

import type { JsonValue } from "../schemas/common";

export const BILLING_METER_IDS = [
	"tool_runs",
	"background_work",
	"storage",
] as const;
export type BillingMeterId = (typeof BILLING_METER_IDS)[number];

export const BILLING_METER_NAMES: Record<BillingMeterId, string> = {
	tool_runs: "Tool runs",
	background_work: "Background work",
	storage: "Storage",
};

export const BILLING_METER_UNITS = {
	tool_runs: "runs",
	background_work: "starts",
	storage: "bytes",
} as const;

/** Bytes in one storage GB-month unit. */
export const STORAGE_GB_BYTES = 1_000_000_000;

export interface BillingMeterPlanConfig {
	/** Units included for the whole organization each period. */
	includedBase: number;
	/** Units included for each active agent each period. */
	includedPerAgent: number;
	/** Credits charged per `chargeUnitSize` units beyond the allowance. */
	creditsPerUnit: number;
	/** Units per billed overage unit (bytes per GB for storage; 1 for counts). */
	chargeUnitSize: number;
}

export const DEFAULT_BILLING_METERS: Record<
	BillingMeterId,
	BillingMeterPlanConfig
> = {
	tool_runs: {
		includedBase: 0,
		includedPerAgent: 2_000,
		creditsPerUnit: 0.1,
		chargeUnitSize: 1,
	},
	background_work: {
		includedBase: 0,
		includedPerAgent: 300,
		creditsPerUnit: 1,
		chargeUnitSize: 1,
	},
	storage: {
		includedBase: 5 * STORAGE_GB_BYTES,
		includedPerAgent: STORAGE_GB_BYTES,
		creditsPerUnit: 50,
		chargeUnitSize: STORAGE_GB_BYTES,
	},
};

function numberOverride(
	overrides: Record<string, JsonValue> | undefined,
	key: keyof BillingMeterPlanConfig,
): number | undefined {
	const value = overrides?.[key];
	return typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		Number.isSafeInteger(value * 1000)
		? value
		: undefined;
}

/** A plan's meter configuration: `metadata.meters` overrides, else defaults. */
export function resolveBillingMeterConfig(
	planMetadata: Record<string, JsonValue> | null | undefined,
): Record<BillingMeterId, BillingMeterPlanConfig> {
	const meters = planMetadata?.meters;
	const overrides =
		meters && typeof meters === "object" && !Array.isArray(meters)
			? (meters as Record<string, JsonValue>)
			: undefined;
	const resolved = {} as Record<BillingMeterId, BillingMeterPlanConfig>;
	for (const id of BILLING_METER_IDS) {
		const entry = overrides?.[id];
		const meter =
			entry && typeof entry === "object" && !Array.isArray(entry)
				? (entry as Record<string, JsonValue>)
				: undefined;
		const base = DEFAULT_BILLING_METERS[id];
		resolved[id] = {
			includedBase: numberOverride(meter, "includedBase") ?? base.includedBase,
			includedPerAgent:
				numberOverride(meter, "includedPerAgent") ?? base.includedPerAgent,
			creditsPerUnit:
				numberOverride(meter, "creditsPerUnit") ?? base.creditsPerUnit,
			chargeUnitSize:
				numberOverride(meter, "chargeUnitSize") ?? base.chargeUnitSize,
		};
	}
	return resolved;
}

/** Units included this period: the org base plus the per-agent amount. */
export function billingMeterIncluded(
	config: BillingMeterPlanConfig,
	activeAgents: number,
): number {
	return config.includedBase + config.includedPerAgent * activeAgents;
}

/**
 * Whole credits owed for usage beyond the allowance, cumulative for the
 * period. Settlement charges only the growth of this figure.
 */
export function billingMeterOwedCredits(
	config: BillingMeterPlanConfig,
	included: number,
	used: number,
): number {
	const overage = Math.max(0, used - included);
	return Math.ceil((overage * config.creditsPerUnit) / config.chargeUnitSize);
}
