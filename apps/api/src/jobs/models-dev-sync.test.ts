import { describe, expect, it, vi } from "vite-plus/test";
import {
	modelsDevModelIdForApiKey,
	modelsDevProviderFor,
	modelsDevProviderForOrigin,
} from "@tedix/api-contract/utils/models-dev";
import { normalizeModelsDev, runModelsDevSync } from "./models-dev-sync";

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
	azure: provider("azure"),
	"amazon-bedrock": provider("bedrock"),
	openrouter: provider("openrouter"),
	"cloudflare-workers-ai": provider("@cf/example/model"),
	google: provider("gemini"),
	"google-vertex": provider("vertex"),
};

describe("models.dev normalization", () => {
	it("keeps models from supported providers with prices and token limits", () => {
		const rows = normalizeModelsDev(body);
		expect(rows).toHaveLength(40);
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					provider: "aws-bedrock",
					modelId: "bedrock-0",
				}),
				expect.objectContaining({
					provider: "azure-openai",
					modelId: "azure-0",
				}),
				expect.objectContaining({ provider: "google", modelId: "gemini-0" }),
				expect.objectContaining({
					provider: "google-vertex",
					modelId: "vertex-0",
				}),
				expect.objectContaining({
					provider: modelsDevProviderFor({
						apiKey: {
							vendor: "workers-ai",
							accountId: "fictional",
							secretRef: "TEST_KEY",
						},
					}),
					modelId: "@cf/example/model-0",
					contextTokens: 200000,
					inputMicrousdPerMillion: 35000,
					outputMicrousdPerMillion: 15_000_000,
				}),
			]),
		);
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

	it("uses an Azure deployment's configured base model only for that deployment", () => {
		const key = {
			vendor: "azure-openai" as const,
			deployment: "editor-chat",
			baseModel: "azure-0",
			secretRef: "TEST_KEY",
		};
		const rows = normalizeModelsDev(body);
		const provider = modelsDevProviderFor({ apiKey: key });
		expect(provider).toBe(
			modelsDevProviderForOrigin("https://example.openai.azure.com"),
		);
		const modelId = modelsDevModelIdForApiKey(key, "editor-chat");
		expect(
			rows.find((row) => row.provider === provider && row.modelId === modelId),
		).toMatchObject({ modelId: "azure-0", inputMicrousdPerMillion: 35000 });
		expect(modelsDevModelIdForApiKey(key, "azure-1")).toBe("azure-1");
		expect(
			modelsDevModelIdForApiKey(
				{ ...key, baseModel: undefined },
				"editor-chat",
			),
		).toBe("editor-chat");
	});

	it("skips null entries and keeps the first of duplicate ids", () => {
		const openai = provider("openai");
		const models: Record<string, unknown> = {
			...openai.models,
			broken: null,
			"openai-0-copy": { id: "openai-0", name: "duplicate" },
		};
		const rows = normalizeModelsDev({ ...body, openai: { models } }).filter(
			(row) => row.provider === "openai",
		);
		expect(rows).toHaveLength(5);
		expect(rows.find((row) => row.modelId === "openai-0")?.name).toBe(
			"openai 0",
		);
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

describe("models.dev download", () => {
	it("refuses an oversize body without parsing it", async () => {
		const response = new Response("{}", {
			headers: { "content-length": String(17 * 1024 * 1024) },
		});
		const json = vi.spyOn(response, "json");
		await expect(
			runModelsDevSync({} as CloudflareEnv, async () => response),
		).rejects.toThrow("models.dev response too large");
		expect(json).not.toHaveBeenCalled();
	});

	it("cancels the body of a failed reply", async () => {
		const cancel = vi.fn();
		const response = new Response(new ReadableStream({ cancel }), {
			status: 500,
		});
		await expect(
			runModelsDevSync({} as CloudflareEnv, async () => response),
		).rejects.toThrow("models.dev responded with 500");
		expect(cancel).toHaveBeenCalled();
	});
});
