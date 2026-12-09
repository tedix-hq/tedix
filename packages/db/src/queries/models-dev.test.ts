import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import {
	getLatestModelsDevSnapshot,
	getModelsDevModel,
	listModelsDevModels,
	storeModelsDevSnapshot,
	type ModelsDevModelInput,
} from "./models-dev";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		readFileSync(
			new URL(
				"../../drizzle/20261209172406_models-dev-snapshots/migration.sql",
				import.meta.url,
			),
			"utf8",
		).replaceAll("--> statement-breakpoint", ""),
	);
	return createDbQueryClient(createD1Facade(sqlite));
}

const model = (modelId: string, input = 3_000_000): ModelsDevModelInput => ({
	provider: "anthropic",
	modelId,
	name: modelId,
	contextTokens: 200_000,
	outputTokens: 64_000,
	imageInput: true,
	reasoning: false,
	reasoningEfforts: null,
	inputMicrousdPerMillion: input,
	outputMicrousdPerMillion: 15_000_000,
	cacheReadMicrousdPerMillion: null,
	cacheWriteMicrousdPerMillion: null,
});

describe("models.dev snapshots", () => {
	it("versions each changed snapshot, skips an unchanged one and keeps only the latest few", async () => {
		const db = fixture();
		// More rows than one insert statement carries.
		const many = Array.from({ length: 30 }, (_, i) => model(`m-${i}`));
		const first = await storeModelsDevSnapshot(db, {
			fetchedAt: "2026-12-09T00:00:00.000Z",
			digest: "a",
			models: many,
		});
		expect(first).toEqual({ version: 1, stored: true });
		expect(
			await storeModelsDevSnapshot(db, {
				fetchedAt: "2026-12-10T00:00:00.000Z",
				digest: "a",
				models: many,
			}),
		).toEqual({ version: 1, stored: false });
		for (const digest of ["b", "c", "d", "e", "f"])
			await storeModelsDevSnapshot(db, {
				fetchedAt: "2026-12-11T00:00:00.000Z",
				digest,
				models: [model("claude-x", 1_000_000)],
			});

		const latest = await getLatestModelsDevSnapshot(db);
		expect(latest).toMatchObject({ version: 6, modelCount: 1 });
		expect(
			await listModelsDevModels(db, { version: 6, providers: ["anthropic"] }),
		).toHaveLength(1);
		expect(await listModelsDevModels(db, { version: 1 })).toHaveLength(0);
		expect(
			await getModelsDevModel(db, {
				version: 6,
				provider: "anthropic",
				modelId: "claude-x",
			}),
		).toMatchObject({ inputMicrousdPerMillion: 1_000_000, imageInput: true });
	});
});
