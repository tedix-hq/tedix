/**
 * Parsing for Cloudflare's FOCUS-aligned billable-usage rows.
 */

/**
 * The fields we use from Cloudflare's FOCUS-aligned billable-usage rows.
 */
export interface BillableUsageRow {
	BillingCurrency?: string;
	BillingPeriodStart?: string;
	ChargePeriodStart?: string;
	ChargePeriodEnd?: string;
	ServiceName?: string;
	ServiceFamilyName?: string;
	ConsumedQuantity?: number;
	ConsumedUnit?: string;
	PricingQuantity?: number;
	ContractedCost?: number;
	BilledCost?: number;
}

/**
 * Cloudflare bills Workers AI under this service family. Matched
 * case-insensitively because FOCUS `ServiceFamilyName` is a display-shaped
 * string, not an enum.
 */
export const WORKERS_AI_FAMILY = "workers ai";

/** USD micros. Cloudflare returns a decimal USD amount. */
function toMicros(cost: number): number {
	return Math.round(cost * 1_000_000);
}

export function parseDailyBillableUsage(row: BillableUsageRow) {
	const cost = row.BilledCost ?? row.ContractedCost;
	if (typeof cost !== "number" || !Number.isFinite(cost))
		return "non-numeric-cost";
	const currency = (row.BillingCurrency ?? "USD").toUpperCase();
	if (currency !== "USD") return `non-usd-currency:${currency}`;

	const service = row.ServiceName?.trim();
	const start = new Date(row.ChargePeriodStart ?? "");
	const end = new Date(row.ChargePeriodEnd ?? "");
	if (
		!service ||
		!Number.isFinite(start.getTime()) ||
		!Number.isFinite(end.getTime()) ||
		end <= start ||
		end.getTime() - start.getTime() > 86_400_000
	)
		return "invalid-service-or-daily-period";

	const family = (row.ServiceFamilyName ?? "").trim().toLowerCase();
	const unit = row.ConsumedUnit ?? null;
	const quantity =
		typeof row.ConsumedQuantity === "number" &&
		Number.isFinite(row.ConsumedQuantity)
			? row.ConsumedQuantity
			: null;
	const isRtn = service.toLowerCase() === "regular twitch neurons (rtn)";
	const neurons =
		family === WORKERS_AI_FAMILY &&
		quantity !== null &&
		quantity >= 0 &&
		(/\bneurons?\b/i.test(unit ?? "") || (isRtn && !unit?.trim()))
			? quantity
			: null;
	return {
		day: start.toISOString().slice(0, 10),
		start,
		end,
		service,
		family,
		costMicros: toMicros(cost),
		unit,
		quantity,
		neurons,
	};
}
