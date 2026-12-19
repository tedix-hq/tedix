import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { queryCodemodeAnalyticsSummary } from "./analytics-engine-codemode";

const env = {
	CF_ACCOUNT_ID: "account",
	CF_ANALYTICS_TOKEN: "token",
	ANALYTICS_ENGINE_DATASET: "tedix_analytics_development",
} as CloudflareEnv;

const rpcRows = [
	{
		toolName: "a.one",
		successValue: 1,
		calls: 100,
		durationSum: 1000,
		p50Duration: 10,
	},
	{
		toolName: "b.two",
		successValue: 1,
		calls: 50,
		durationSum: 500,
		p50Duration: 10,
	},
	{
		toolName: "c.three",
		successValue: 0,
		calls: 1,
		durationSum: 9,
		p50Duration: 9,
	},
];

describe("queryCodemodeAnalyticsSummary", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("folds namespace totals from every tool, not only the top N", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				const sql = String(init.body);
				const data = sql.includes("'rpc'") ? rpcRows : [];
				return Response.json({ data, rows: data.length });
			}),
		);

		const summary = await queryCodemodeAnalyticsSummary(
			env,
			"2026-12-18T00:00:00Z",
			"2026-12-19T00:00:00Z",
			{ limit: 2 },
		);

		expect(summary.topTools.map((tool) => tool.toolName)).toEqual([
			"a.one",
			"b.two",
		]);
		const namespaceCalls = summary.byNamespace.reduce(
			(sum, ns) => sum + ns.totalCalls,
			0,
		);
		expect(namespaceCalls).toBe(151);
		expect(summary.byNamespace).toContainEqual(
			expect.objectContaining({
				namespace: "c",
				totalCalls: 1,
				successCalls: 0,
				failedCalls: 1,
			}),
		);
	});
});
