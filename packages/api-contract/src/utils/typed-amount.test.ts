import { describe, expect, it } from "vite-plus/test";
import { workbookFromProjection } from "./os-output-content";
import { typedAmount, typedCell } from "./typed-amount";
import { evaluateWorkbook } from "./workbook-formulas";

describe("typed amounts", () => {
	it.each([
		["€2,400", "en-US", 2400, "EUR"],
		["€2,400", "de-DE", 2400, "EUR"],
		["€1.200", "en-US", 1200, "EUR"],
		["2400 €", "en-US", 2400, "EUR"],
		["1.200,00 €", "en-US", 1200, "EUR"],
		["1\u202f200,50\u00a0€", "fr-FR", 1200.5, "EUR"],
		["-€20", "en-US", -20, "EUR"],
		["EUR 89.90", "en-US", 89.9, "EUR"],
		["$5", "en-CA", 5, "CAD"],
		["$5", "de-DE", 5, "USD"],
		["350,50", "en-US", 350.5, undefined],
		["2,400", "en-US", 2400, undefined],
		["2,400", "de-DE", 2.4, undefined],
		["1,250,000.75", "en-US", 1250000.75, undefined],
	])("reads %s in %s", (text, locale, value, currency) => {
		expect(typedAmount(text, { locale })).toMatchObject({
			value,
			...(currency ? { currency } : {}),
		});
	});

	it.each([
		"1200",
		"1.200",
		"1,2",
		"555 123",
		"10.0.0.1",
		"2026-01-05",
		"5 $ 3",
		"€",
		"3 apples",
		"1,2,3",
	])("leaves %s as it is", (text) => {
		expect(typedAmount(text, { locale: "en-US" })).toBeNull();
	});

	it("keeps text and date cells as typed", () => {
		expect(typedCell("€5", { numberFormat: "text" })).toEqual({
			input: "€5",
			format: { numberFormat: "text" },
		});
	});

	it("does not add part of a text to a total", () => {
		const total = (...values: string[]) =>
			evaluateWorkbook(
				workbookFromProjection({
					kind: "sheet",
					columns: ["A"],
					rows: [
						...values.map((value) => [value]),
						[`=SUM(A1:A${values.length})`],
					],
				}),
			).sheets[0]!.rows.at(-1)![0]!.value;
		expect(total("350,50", "€2,400", "1.200,00 €")).toBe(3950.5);
		expect(total("100", "2026-01-05", "3 apples")).toBe(100);
		expect(total("100", "=SUM(A1:A2)")).toBe("#CYCLE!");
	});
});
