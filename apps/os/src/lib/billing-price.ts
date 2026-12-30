import { formatCurrency } from "@/lib/format";

/**
 * Human-facing balances and totals should never expose storage precision.
 * Render at most cents: whole amounts without decimals, others with two
 * ("$45.26", "$0.90", "$25", "$0").
 */
export function formatCurrencyAmount(
	amount: number,
	currency = "usd",
	maximumFractionDigits = 2,
) {
	const scale = 10 ** maximumFractionDigits;
	const whole = Math.round(amount * scale) % scale === 0;
	return formatCurrency(amount, currency.toUpperCase(), {
		minimumFractionDigits: whole ? 0 : Math.min(2, maximumFractionDigits),
		maximumFractionDigits,
	});
}

export function formatBillingAmount(micros: number, currency = "usd") {
	return formatCurrencyAmount(micros / 1_000_000, currency);
}
