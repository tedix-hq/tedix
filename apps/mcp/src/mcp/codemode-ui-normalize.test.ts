import { expect, it } from "vite-plus/test";
import { normalizeOffers, normalizePrice } from "./codemode-ui-offers";
import { parseNumericString } from "./codemode-ui-records";

it.each([
	["1.234,56 €", 1234.56, "EUR"],
	["12,345.67", 12345.67, "USD"],
])("keeps %s in Code Mode prices and offers", (price, amount, currency) => {
	expect(parseNumericString(price)).toBe(amount);
	expect(normalizePrice({ price })).toEqual({
		amount,
		currency,
		formatted: price,
	});
	expect(normalizeOffers({ offers: [{ merchant: "Example", price }] })).toEqual(
		[{ merchantName: "Example", price: amount, currency }],
	);
});

it.each([
	["1.234.567,890", 1234567.89],
	["1,234,567.89", 1234567.89],
	["1,234", 1234],
	["12,34", 12.34],
	["12.34", 12.34],
	["€", null],
])("parses %s as %s", (price, amount) => {
	expect(parseNumericString(price)).toBe(amount);
});
