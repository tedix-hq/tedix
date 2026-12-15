import { expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { storeModelsDevSnapshot } from "@tedix/db/queries/models-dev";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { estimateModelsDevCost } from "./models-dev-catalog";

it("prices exact and region-stripped Bedrock IDs with two reads per estimate", async () => {
	const sqlite = createMigratedSqlite();
	const d1 = createD1Facade(sqlite);
	const prepare = vi.spyOn(d1, "prepare");
	const db = createDbQueryClient(d1);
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

	prepare.mockClear();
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
	expect(prepare).toHaveBeenCalledTimes(2);

	prepare.mockClear();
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
	expect(prepare).toHaveBeenCalledTimes(2);
});
