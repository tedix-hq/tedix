import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	firstString,
	parseNumericString,
	recordFrom,
} from "./codemode-ui-records";

export function normalizePrice(
	row: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const value =
		row.price ??
		row.priceEUR ??
		row.priceUsd ??
		row.priceUSD ??
		row.priceText ??
		row.priceDisplay ??
		row.amount ??
		row.cost ??
		row.total ??
		row.lowestPrice;
	const explicitCurrency = firstString(row, ["currency", "priceCurrency"]);
	const currency =
		explicitCurrency ??
		(row.priceEUR !== undefined
			? "EUR"
			: row.priceUsd !== undefined || row.priceUSD !== undefined
				? "USD"
				: undefined) ??
		(typeof value === "string" ? inferCurrencyFromText(value) : undefined) ??
		"USD";
	if (isRecord(value) && typeof value.amount === "number") {
		return {
			amount: value.amount,
			currency: firstString(value, ["currency"]) ?? currency,
			...(typeof value.original === "number"
				? { original: value.original }
				: {}),
			...(firstString(value, ["formatted"])
				? {
						formatted: firstString(value, ["formatted"]),
					}
				: {}),
		};
	}
	if (typeof value === "number") {
		return {
			amount: value,
			currency,
			...(firstString(row, ["priceDisplay", "priceText", "formattedPrice"])
				? {
						formatted: firstString(row, [
							"priceDisplay",
							"priceText",
							"formattedPrice",
						]),
					}
				: {}),
		};
	}
	if (typeof value === "string") {
		const amount = parseNumericString(value);
		if (typeof amount === "number") {
			return {
				amount,
				currency: inferCurrencyFromText(value) ?? currency,
				formatted: value,
			};
		}
	}
	return undefined;
}

export function normalizeRating(
	row: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const value = row.rating ?? row.score;
	if (isRecord(value) && typeof value.value === "number") {
		return {
			value: value.value,
			...(typeof value.count === "number" ? { count: value.count } : {}),
			...(typeof value.max === "number" ? { max: value.max } : {}),
		};
	}
	if (typeof value === "number") return { value, max: value > 5 ? 100 : 5 };
	return undefined;
}

export function normalizeOffers(
	row: Record<string, unknown>,
): Record<string, unknown>[] {
	const offers = Array.isArray(row.offers) ? row.offers.filter(recordFrom) : [];
	return offers.flatMap((offer, index) => {
		const price = offer.price;
		const amount =
			typeof price === "number"
				? price
				: typeof price === "string"
					? parseNumericString(price)
					: null;
		if (typeof amount !== "number") return [];
		const merchantName =
			firstString(offer, ["merchantName", "merchant", "seller", "store"]) ??
			`Offer ${index + 1}`;
		return {
			merchantName,
			price: amount,
			currency:
				firstString(offer, ["currency"]) ??
				inferCurrencyFromText(typeof price === "string" ? price : "") ??
				firstString(row, ["currency"]) ??
				"USD",
			...(firstString(offer, ["merchantId"])
				? {
						merchantId: firstString(offer, ["merchantId"]),
					}
				: {}),
			...(firstString(offer, ["url", "link", "href"])
				? {
						url: firstString(offer, ["url", "link", "href"]),
					}
				: {}),
		};
	});
}

export function normalizeSeller(
	row: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const name = firstString(row, [
		"sellerName",
		"seller",
		"merchant",
		"merchantName",
	]);
	if (!name) return undefined;
	return {
		name,
		...(firstString(row, ["sellerId", "merchantId"])
			? {
					id: firstString(row, ["sellerId", "merchantId"]),
				}
			: {}),
	};
}

export function inferCurrency(
	rows: Record<string, unknown>[],
): string | undefined {
	for (const row of rows) {
		const explicit = firstString(row, ["currency", "priceCurrency"]);
		if (explicit) return explicit;
		if (row.priceEUR !== undefined) return "EUR";
		if (row.priceUsd !== undefined || row.priceUSD !== undefined) return "USD";
		const price = row.price;
		if (isRecord(price)) {
			const currency = firstString(price, ["currency"]);
			if (currency) return currency;
		}
		if (typeof price === "string") {
			const currency = inferCurrencyFromText(price);
			if (currency) return currency;
		}
		for (const key of ["priceText", "priceDisplay", "formattedPrice"]) {
			const currency = inferCurrencyFromText(firstString(row, [key]) ?? "");
			if (currency) return currency;
		}
	}
	return undefined;
}

function inferCurrencyFromText(value: string): string | undefined {
	if (value.includes("€")) return "EUR";
	if (value.includes("£")) return "GBP";
	if (value.includes("$")) return "USD";
	return undefined;
}
