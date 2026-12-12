import { describe, expect, it } from "vite-plus/test";
import {
	buildCallCostAnalyticsDataPoint,
	CALL_COST_ANALYTICS_BLOB_ORDER,
	CALL_COST_ANALYTICS_DOUBLE,
	CALL_COST_ANALYTICS_DOUBLE_ORDER,
	callCostAnalyticsEvent,
	mergeCallCostAnalyticsEvents,
} from "./call-cost-analytics";

describe("Call-cost Analytics Engine data point contract", () => {
	it("preserves original double1..double8 positions and appends the call weight", () => {
		expect(CALL_COST_ANALYTICS_DOUBLE).toEqual({
			costUsd: "double1",
			priced: "double2",
			inputTokens: "double3",
			outputTokens: "double4",
			totalTokens: "double5",
			cacheReadTokens: "double6",
			cacheWriteTokens: "double7",
			reasoningTokens: "double8",
			calls: "double9",
		});

		const event = callCostAnalyticsEvent({
			provider: "openai",
			model: "gpt-5.4",
			orgId: "org-1",
			tediId: null,
			sessionType: "kernel",
			dataQuality: "ok",
			estimatedCostUsd: 0.0125,
			inputTokens: 1200,
			outputTokens: 350,
			totalTokens: 1550,
			cacheReadTokens: 800,
			cacheWriteTokens: 100,
			reasoningTokens: 220,
		});

		const point = buildCallCostAnalyticsDataPoint(event);
		expect(point.blobs).toHaveLength(CALL_COST_ANALYTICS_BLOB_ORDER.length);
		expect(point.doubles).toHaveLength(CALL_COST_ANALYTICS_DOUBLE_ORDER.length);
		expect(point).toEqual({
			blobs: ["call_cost", "openai", "gpt-5.4", "", "ok", "kernel"],
			doubles: [0.0125, 1, 1200, 350, 1550, 800, 100, 220, 1],
			indexes: ["org-1"],
		});
	});

	// Analytics Engine rejects writes past 250 points per invocation, so a
	// cron page burst must collapse into one point per dimension set.
	it("merges rows with identical dimensions and keeps unpriced rows apart", () => {
		const row = {
			provider: "workers-ai",
			model: "@cf/example/model",
			orgId: "org-1",
			dataQuality: "ok",
			sessionType: "kernel",
			inputTokens: 10,
			outputTokens: 5,
			totalTokens: 15,
		};
		const events = [
			...Array.from({ length: 300 }, () =>
				callCostAnalyticsEvent({ ...row, estimatedCostUsd: 0.5 }),
			),
			callCostAnalyticsEvent({ ...row, estimatedCostUsd: null }),
		];

		const merged = mergeCallCostAnalyticsEvents(events);
		expect(merged).toHaveLength(2);
		expect(buildCallCostAnalyticsDataPoint(merged[0]!).doubles).toEqual([
			150, 1, 3000, 1500, 4500, 0, 0, 0, 300,
		]);
		expect(buildCallCostAnalyticsDataPoint(merged[1]!).doubles).toEqual([
			0, 0, 10, 5, 15, 0, 0, 0, 1,
		]);
	});
});
