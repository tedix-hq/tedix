import { describe, expect, it } from "vite-plus/test";
import {
	isRunnerBedrockModel,
	summarizeRunnerBedrock,
} from "./runner-bedrock-spend";

const group = (
	bucket: string,
	model: string | null,
	runs: number,
	costUsd: number | null,
) => ({ bucket, model, runs, costUsd, input: 100, output: 10 });

describe("summarizeRunnerBedrock", () => {
	it("totals only Bedrock models, by day, and counts unpriced runs apart", () => {
		const summary = summarizeRunnerBedrock([
			group("2026-12-15", "amazon-bedrock/us.anthropic.claude-opus-5-5", 2, 10),
			group(
				"2026-12-15",
				"opencode/amazon-bedrock/us.anthropic.claude-haiku-5-5",
				1,
				1,
			),
			group("2026-12-15", "gpt-6.2-sol", 5, 50),
			group(
				"2026-12-16",
				"amazon-bedrock/us.anthropic.claude-opus-5-5",
				1,
				null,
			),
		]);
		expect(summary).toMatchObject({
			costUsd: 11,
			calls: 4,
			unpricedCalls: 1,
			tokens: 330,
			daily: [
				{ day: "2026-12-15", costUsd: 11, calls: 3 },
				{ day: "2026-12-16", costUsd: 0, calls: 1 },
			],
		});
		expect(summary.models).toHaveLength(2);
	});

	it("does not treat a model that merely mentions Bedrock as Bedrock", () => {
		expect(isRunnerBedrockModel("anthropic/claude-bedrock-like")).toBe(false);
		expect(isRunnerBedrockModel(null)).toBe(false);
	});
});
