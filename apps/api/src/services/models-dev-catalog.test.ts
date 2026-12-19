import { expect, it } from "vite-plus/test";
import { storeModelsDevSnapshot } from "@tedix/db/queries/models-dev";
import { migratedCoreFixture } from "../../test/core-postgres";
import { estimateModelsDevCost } from "./models-dev-catalog";

it("prices exact and region-stripped Bedrock IDs with two reads per estimate", async () => {
	const queries: string[] = [];
	const { db } = await migratedCoreFixture((query) => queries.push(query));
	const base = {
		provider: "aws-bedrock",
		modelId: "anthropic.example",
		name: "Example",
		inputMicrousdPerMillion: 1_000_000,
		outputMicrousdPerMillion: 1_000_000,
	};
	await storeModelsDevSnapshot(db, {
		fetchedAt: "2026-01-01T00:00:00Z",
		digest: "test",
		models: [
			base,
			{
				...base,
				modelId: "us.anthropic.example",
				inputMicrousdPerMillion: 2_000_000,
			},
		],
	});
	const providerOrigin = "https://bedrock-runtime.us-east-1.amazonaws.com";
	const usage = {
		inputTokens: 1_000,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};

	queries.length = 0;
	expect(
		await estimateModelsDevCost(
			db,
			{
				providerOrigin,
				modelId: "us.anthropic.example",
			},
			usage,
		),
	).toEqual({ costUsd: 0.002, rateVersionId: "models-dev:v1" });
	expect(queries).toHaveLength(2);

	queries.length = 0;
	expect(
		await estimateModelsDevCost(
			db,
			{
				providerOrigin,
				modelId: "eu.anthropic.example",
			},
			usage,
		),
	).toEqual({ costUsd: 0.001, rateVersionId: "models-dev:v1" });
	expect(queries).toHaveLength(2);
});
