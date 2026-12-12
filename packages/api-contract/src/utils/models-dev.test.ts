import { describe, expect, it } from "vite-plus/test";
import { isModelsDevRetired } from "./models-dev";

const catalog = [
	{ provider: "anthropic" as const, modelId: "claude-a" },
	{ provider: "aws-bedrock" as const, modelId: "anthropic.claude-b" },
];

describe("isModelsDevRetired", () => {
	it("flags a model the synced list no longer has", () => {
		expect(isModelsDevRetired(catalog, "anthropic", "claude-old")).toBe(true);
		expect(isModelsDevRetired(catalog, "anthropic", "claude-a")).toBe(false);
	});

	it("never flags before a sync or for providers models.dev does not list", () => {
		expect(isModelsDevRetired([], "anthropic", "claude-old")).toBe(false);
		expect(isModelsDevRetired(catalog, "azure-openai", "my-deployment")).toBe(
			false,
		);
	});

	it("matches Bedrock ids with a regional prefix", () => {
		expect(
			isModelsDevRetired(catalog, "aws-bedrock", "us.anthropic.claude-b"),
		).toBe(false);
	});
});
