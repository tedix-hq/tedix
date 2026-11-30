import { describe, expect, it } from "vite-plus/test";
import { pickByRoutingMode } from "./routing-mode";

const candidates = [
	{ key: "strong", attempts: 20, successRate: 0.95, costPerSuccessUsd: 4 },
	{ key: "close", attempts: 20, successRate: 0.92, costPerSuccessUsd: 2 },
	{ key: "cheap", attempts: 20, successRate: 0.82, costPerSuccessUsd: 0.5 },
	{ key: "unmeasured", attempts: 2, successRate: 1, costPerSuccessUsd: 0.1 },
];

describe("pickByRoutingMode", () => {
	it("chooses by mode among measured candidates only", () => {
		const pick = (mode: "adaptive" | "quality" | "economy", floor = 0.8) =>
			pickByRoutingMode(candidates, { mode, economySuccessFloor: floor })?.key;
		expect(pick("quality")).toBe("strong");
		expect(pick("adaptive")).toBe("close");
		expect(pick("economy")).toBe("cheap");
		expect(pick("economy", 0.9)).toBe("close");
	});

	it("falls back to the most successful when nothing reaches the Economy floor", () => {
		expect(
			pickByRoutingMode(candidates, {
				mode: "economy",
				economySuccessFloor: 0.99,
			}),
		).toMatchObject({ key: "strong", reason: expect.stringContaining("99%") });
		expect(
			pickByRoutingMode([candidates[3]!], {
				mode: "quality",
				economySuccessFloor: 0.8,
			}),
		).toBeNull();
	});
});
