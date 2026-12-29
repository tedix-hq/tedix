import { describe, expect, it } from "vite-plus/test";
import { WORKBOOK_CUSTOM_FUNCTIONS } from "./workbook-custom-functions";

const mode = WORKBOOK_CUSTOM_FUNCTIONS.MODE!;

describe("MODE", () => {
	it("returns the first value among tied modes", () => {
		expect(mode([1, [2, 2, 1]])).toBe(1);
		expect(mode([-0, 0])).toBe(-0);
	});

	it("returns #N/A when no number repeats", () => {
		expect(mode([1, 2, "2", NaN, NaN])).toEqual(new Error("#N/A"));
	});

	it("finds the mode of 50,000 numbers in under 100 ms", () => {
		const values = Array.from({ length: 50_000 }, (_, index) => index);
		values[values.length - 1] = 42;

		const start = performance.now();
		const result = mode([values]);
		const elapsed = performance.now() - start;

		expect(result).toBe(42);
		expect(elapsed).toBeLessThan(100);
	});
});
