import { describe, expect, it } from "vite-plus/test";
import { indexModelsDev } from "./models-dev";

const catalog = indexModelsDev([
	{ provider: "anthropic" as const, modelId: "claude-a" },
	{ provider: "aws-bedrock" as const, modelId: "anthropic.claude-b" },
]);

describe("indexModelsDev.isRetired", () => {
	it("flags a model the synced list no longer has", () => {
		expect(catalog.isRetired("anthropic", "claude-old")).toBe(true);
		expect(catalog.isRetired("anthropic", "claude-a")).toBe(false);
	});

	it("never flags before a sync or for providers models.dev does not list", () => {
		expect(indexModelsDev([]).isRetired("anthropic", "claude-old")).toBe(false);
		expect(catalog.isRetired("azure-openai", "my-deployment")).toBe(false);
	});

	it("resolves regional aliases only for Bedrock and prefers exact rates", () => {
		expect(catalog.isRetired("aws-bedrock", "us.anthropic.claude-b")).toBe(
			false,
		);
		expect(catalog.get("anthropic", "us.claude-a")).toBeUndefined();
		const rates = indexModelsDev([
			{ provider: "aws-bedrock", modelId: "model", price: 1 },
			{ provider: "aws-bedrock", modelId: "eu.model", price: 2 },
		]);
		expect(rates.get("aws-bedrock", "eu.model")?.price).toBe(2);
		expect(rates.get("aws-bedrock", "us.model")?.price).toBe(1);
	});
});
