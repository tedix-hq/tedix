import { describe, expect, it } from "vite-plus/test";
import { summarizeAgentUsage } from "./agent-usage-summary";

const group = (
	bucket: string,
	harness: string,
	model: string | null,
	costUsd: number | null,
	tokens: number | null,
) => ({
	bucket,
	harness,
	model,
	basis: null,
	runs: 1,
	costUsd,
	input: tokens,
	output: tokens === null ? null : 0,
	cached: null,
	cacheEligibleInput: null,
});

describe("agent usage summary", () => {
	it("totals runs as /usage does, with credit value and empty days", () => {
		const summary = summarizeAgentUsage({
			from: "2026-12-01T12:00:00.000Z",
			to: "2026-12-04T12:00:00.000Z",
			hourly: false,
			groups: [
				group("2026-12-01", "claude", "opus", 2, 100),
				group("2026-12-01", "claude-code", "opus", null, null),
				group("2026-12-03", "codex", "gpt", 5, 50),
			],
			credits: [{ bucket: "2026-12-03", credits: 1_000 }],
			creditFx: {
				microUsdPerEur: 1_100_000,
				source: "https://example.com/fx",
				asOf: "2026-12-01",
			},
		});
		expect(summary.harnesses).toEqual([
			{ harness: "Codex", runs: 1, unpricedRuns: 0, tokens: 50, costUsd: 5 },
			{ harness: "Claude", runs: 2, unpricedRuns: 1, tokens: 100, costUsd: 2 },
		]);
		expect(summary.models.map((row) => [row.model, row.runs])).toEqual([
			["gpt", 1],
			["opus", 2],
		]);
		expect(
			summary.trend.map((row) => [row.bucket, row.runs, row.estimatedUsd]),
		).toEqual([
			["2026-12-01", 2, 2],
			["2026-12-02", 0, null],
			["2026-12-03", 1, 16],
			["2026-12-04", 0, null],
		]);
		expect(summary.total).toMatchObject({
			runs: 3,
			unpricedRuns: 1,
			costUsd: 7,
			credits: 1_000,
			creditsUsd: 11,
			estimatedUsd: 18,
		});
	});
});
