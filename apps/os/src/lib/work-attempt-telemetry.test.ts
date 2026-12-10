import { describe, expect, it } from "vite-plus/test";
import { sumWorkRunCost } from "./work-attempt-telemetry";

const run = (cost?: number) => ({
	runnerMetrics: cost === undefined ? {} : { estimatedCostUsd: cost },
});

describe("sumWorkRunCost", () => {
	it("adds reported runs and counts unreported ones instead of adding $0", () => {
		const total = sumWorkRunCost([run(1.25), run(), run(0.5)]);
		expect(total?.totalUsd).toBeCloseTo(1.75);
		expect(total?.unreported).toBe(1);
		expect(total?.runs).toBe(3);
	});

	it("says nothing when no run reported a cost", () => {
		expect(sumWorkRunCost([run(), run()])).toBeNull();
	});
});
