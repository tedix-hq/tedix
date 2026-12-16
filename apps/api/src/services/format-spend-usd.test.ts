import { describe, expect, it } from "vite-plus/test";
import { formatSpendUsd } from "./format-spend-usd";

describe("formatSpendUsd", () => {
	it("keeps sub-cent limits readable", () => {
		expect(formatSpendUsd(0.004)).toBe("$0.004");
		expect(formatSpendUsd(0.0001)).toBe("$0.0001");
		expect(formatSpendUsd(0.5)).toBe("$0.50");
		expect(formatSpendUsd(0)).toBe("$0.00");
		expect(formatSpendUsd(12.3)).toBe("$12.30");
	});
});
