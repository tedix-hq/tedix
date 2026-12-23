import { describe, expect, it } from "vite-plus/test";
import { indexModelsDev } from "./models-dev";

const catalog = indexModelsDev([
	{ provider: "anthropic", modelId: "claude-a" },
	{ provider: "aws-bedrock", modelId: "anthropic.claude-b", price: 1 },
	{ provider: "aws-bedrock", modelId: "eu.anthropic.claude-b", price: 2 },
]);

describe("indexModelsDev", () => {
	it("flags missing models only when their provider has synced", () => {
		expect(catalog.isRetired("anthropic", "claude-old")).toBe(true);
		expect(catalog.isRetired("anthropic", "claude-a")).toBe(false);
		expect(catalog.isRetired("azure-openai", "my-deployment")).toBe(false);
	});

	it("resolves regional aliases only for Bedrock and prefers exact rates", () => {
		expect(catalog.isRetired("aws-bedrock", "us.anthropic.claude-b")).toBe(
			false,
		);
		expect(catalog.get("anthropic", "us.claude-a")).toBeUndefined();
		expect(catalog.get("aws-bedrock", "eu.anthropic.claude-b")?.price).toBe(2);
		expect(catalog.get("aws-bedrock", "us.anthropic.claude-b")?.price).toBe(1);
	});
});
