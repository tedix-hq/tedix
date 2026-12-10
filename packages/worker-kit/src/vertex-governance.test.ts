import { describe, expect, it } from "vite-plus/test";
import {
	assertVertexBudgetAllowed,
	evaluateVertexDailyBudget,
	VERTEX_DAILY_BUDGET_USD,
} from "./vertex-governance";

const totals = (
	over: Partial<Parameters<typeof evaluateVertexDailyBudget>[0]>,
) => ({
	callCount: 0,
	totalTokens: 0,
	knownCostUsd: 0,
	quarantinedCalls: 0,
	...over,
});

describe("evaluateVertexDailyBudget", () => {
	it("refuses once the priced daily budget is recorded", () => {
		const verdict = evaluateVertexDailyBudget(
			totals({ knownCostUsd: VERTEX_DAILY_BUDGET_USD, callCount: 3 }),
		);
		expect(verdict.allowed).toBe(false);
		expect(assertVertexBudgetAllowed.bind(null, verdict)).toThrow(
			/daily budget recorded/,
		);
	});
});
