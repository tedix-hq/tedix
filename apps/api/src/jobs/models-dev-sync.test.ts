import { describe, expect, it } from "vite-plus/test";
import { normalizeModelsDev } from "./models-dev-sync";

const provider = (id: string, count = 5) => ({
	models: Object.fromEntries(
		Array.from({ length: count }, (_, i) => [
			`${id}-${i}`,
			{
				id: `${id}-${i}`,
				name: `${id} ${i}`,
				reasoning: i === 0,
				tool_call: i === 0,
				attachment: true,
				reasoning_options: [
					{ type: "toggle" },
					{ type: "effort", values: ["low", "high"] },
				],
				modalities: { input: ["text", "image"] },
				limit: { context: 200000, output: 8000 },
				cost: { input: 0.035, output: 15, cache_read: 0.3 },
			},
		]),
	),
});
const body = {
	anthropic: provider("anthropic"),
	openai: provider("openai"),
	"amazon-bedrock": provider("bedrock"),
	openrouter: provider("openrouter"),
	google: provider("google"),
};

describe("models.dev normalization", () => {
	it("keeps every listed provider with whole micro-USD prices and reasoning efforts", () => {
		const rows = normalizeModelsDev(body);
		expect(rows).toHaveLength(25);
		expect(rows.find((r) => r.provider === "aws-bedrock")).toBeDefined();
		expect(rows.find((r) => r.provider === "google")).toBeDefined();
		expect(rows[1]?.toolCall).toBe(false);
		expect(rows[0]).toMatchObject({
			provider: "anthropic",
			imageInput: true,
			toolCall: true,
			fileInput: true,
			contextTokens: 200000,
			inputMicrousdPerMillion: 35000,
			outputMicrousdPerMillion: 15_000_000,
			cacheReadMicrousdPerMillion: 300000,
			cacheWriteMicrousdPerMillion: null,
			reasoningEfforts: '["low","high"]',
		});
	});

	it("refuses a body that would empty a provider's list", () => {
		expect(() =>
			normalizeModelsDev({ ...body, openai: provider("openai", 1) }),
		).toThrow("too few openai");
		expect(() =>
			normalizeModelsDev({ ...body, openrouter: undefined }),
		).toThrow("no openrouter list");
	});
});
