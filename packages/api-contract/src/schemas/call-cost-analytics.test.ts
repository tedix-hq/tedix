import { describe, expect, it } from "vite-plus/test";
import {
	buildCallCostAnalyticsDataPoint,
	CALL_COST_ANALYTICS_BLOB_ORDER,
	CALL_COST_ANALYTICS_DOUBLE,
	CALL_COST_ANALYTICS_DOUBLE_ORDER,
	callCostAnalyticsEvent,
} from "./call-cost-analytics";

describe("Call-cost Analytics Engine data point contract", () => {
	it("preserves original double1..double5 positions and appends cache/reasoning tokens", () => {
		expect(CALL_COST_ANALYTICS_DOUBLE).toEqual({
			costUsd: "double1",
			priced: "double2",
			inputTokens: "double3",
			outputTokens: "double4",
			totalTokens: "double5",
			cacheReadTokens: "double6",
			cacheWriteTokens: "double7",
			reasoningTokens: "double8",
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
			doubles: [0.0125, 1, 1200, 350, 1550, 800, 100, 220],
			indexes: ["org-1"],
		});
	});

	it("defaults missing optional cache and reasoning token counts to zero", () => {
		const point = buildCallCostAnalyticsDataPoint(
			callCostAnalyticsEvent({
				provider: "workers-ai",
				model: "@cf/cloudflare/clef-flash",
				estimatedCostUsd: null,
				inputTokens: 400,
				outputTokens: 24,
				totalTokens: 424,
			}),
		);
		expect(point.doubles).toEqual([0, 0, 400, 24, 424, 0, 0, 0]);
		expect(point.indexes).toEqual(["unattributed"]);
	});
});
