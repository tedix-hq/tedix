import assert from "node:assert/strict";
import { modelCatalogEntry } from "@tedix/api-contract/test/model-catalog";
import {
	findCatalogEntry,
	ModelCatalogEntrySchema,
} from "@tedix/api-contract/schemas/model-catalog";
import { gatewayCatalogEntries } from "@tedix/api-contract/utils/runner-providers";
import { resolveModelInputBudgetTokens } from "./model-input-budget";
import { ModelGenerationPolicySchema } from "@tedix/api-contract/schemas/model-generation";
import {
	configureFacetGeneration,
	FACET_GENERATION_SETTINGS,
	resolveFacetGeneration as resolveGeneration,
} from "./facet-generation-settings";
import { generationForSurface, normalizeModelPolicy } from "./model-policy";

const catalog = [
	modelCatalogEntry("workers-ai/@cf/meta/llama-3.2-3b-instruct", {
		reasoning: false,
	}),
	modelCatalogEntry("workers-ai/@cf/openai/gpt-oss-120b"),
	modelCatalogEntry("azure-openai/gpt-5.6-terra"),
	modelCatalogEntry("azure-openai/gpt-6.1-sol", {
		reasoningEfforts: ["low", "medium"],
	}),
	modelCatalogEntry("cloudflare/auto"),
];
const resolveFacetGeneration: typeof resolveGeneration = (
	model,
	profile,
	override,
	entries = catalog,
) => resolveGeneration(model, profile, override, entries);

const gatewayEntries = gatewayCatalogEntries({
	"gateway/test": {
		name: "Test gateway",
		kind: "gateway",
		enabled: true,
		billing: "Your gateway",
		gateway: {
			type: "openai-compatible",
			baseUrl: "https://gateway.example.com/v1",
			keySecretRef: "TEST_GATEWAY_KEY",
		},
		efforts: [],
		models: { "vendor/custom": { limit: { context: 32_000, output: 4_096 } } },
	},
});
const gatewayRef = "gateway/test/vendor/custom";
const gatewayEntry = ModelCatalogEntrySchema.parse(
	findCatalogEntry(gatewayRef, gatewayEntries),
);
assert.equal(
	resolveModelInputBudgetTokens(gatewayRef, gatewayEntry.contextTokens),
	32_000,
);
assert.equal(
	resolveFacetGeneration(
		{ provider: "gateway", model: "test/vendor/custom" },
		{},
		{},
		gatewayEntries,
	).turnConfig.maxOutputTokens,
	4_096,
);

const terra = { provider: "azure-openai", model: "gpt-5.6-terra" } as const;
assert.deepEqual(resolveFacetGeneration(terra).turnConfig, {
	maxOutputTokens: 16_000,
	providerOptions: { azure: { reasoningEffort: "medium" } },
});
const limitedAzureCatalog = [
	modelCatalogEntry("azure-openai/gpt-5.6-terra", { maxOutputTokens: 8192 }),
];
assert.equal(
	resolveFacetGeneration(terra, {}, {}, limitedAzureCatalog).turnConfig
		.maxOutputTokens,
	8192,
);
assert.throws(
	() =>
		resolveFacetGeneration(
			terra,
			{},
			{ maxOutputTokens: 8193 },
			limitedAzureCatalog,
		),
	/configured 8192-token limit/,
);
const policy = normalizeModelPolicy({
	chatModelRef: "cloudflare/auto",
	cronModelRef: "cloudflare/auto",
	observerModelRef: "cloudflare/auto",
	generation: {
		chat: { reasoningEffort: "high", maxOutputTokens: 32_000 },
		cron: { reasoningEffort: "low" },
	},
});
assert.deepEqual(generationForSurface(policy, "cron"), {
	reasoningEffort: "low",
	maxOutputTokens: 32_000,
});
assert.deepEqual(generationForSurface(policy, "observer"), {});
const restored = JSON.parse(
	JSON.stringify(generationForSurface(policy, "chat")),
);
assert.deepEqual(
	configureFacetGeneration(
		{ runId: "run", generation: restored },
		{ runId: "run", generation: { reasoningEffort: "low" } },
	),
	restored,
);
assert.deepEqual(
	configureFacetGeneration(
		{ runId: "run", generation: restored },
		{ runId: "next", generation: { reasoningEffort: "low" } },
	),
	{ reasoningEffort: "low" },
);
assert.equal(
	resolveFacetGeneration(terra, restored).resolved.reasoningEffort,
	"high",
);
assert.deepEqual(
	resolveFacetGeneration(terra, restored, {
		maxOutputTokens: 1500,
		reasoningEffort: "none",
	}).resolved,
	{
		...terra,
		maxOutputTokens: 1500,
		reasoningEffort: "none",
	},
);
assert.throws(() =>
	ModelGenerationPolicySchema.parse({ chat: { thinking: "high" } }),
);
assert.throws(() => resolveFacetGeneration(terra, { maxOutputTokens: 0 }));
assert.throws(() =>
	resolveFacetGeneration(terra, { maxOutputTokens: 128_001 }),
);
assert.throws(
	() =>
		resolveFacetGeneration(
			{ ...terra, model: "unknown" },
			{ maxOutputTokens: 32_000 },
		),
	/limit/,
);
assert.throws(
	() =>
		resolveFacetGeneration(
			{ provider: "workers-ai", model: "@cf/meta/llama-3.1-8b-instruct" },
			{ reasoningEffort: "high" },
		),
	/unsupported/,
);
assert.deepEqual(
	resolveFacetGeneration(
		{ provider: "workers-ai", model: "@cf/meta/llama-3.2-3b-instruct" },
		{ reasoningEffort: "none", maxOutputTokens: 1500 },
	).turnConfig,
	{ maxOutputTokens: 1500 },
);
// A reasoning-capable Workers AI model cannot take an effort on the wire, so
// "none" resolves to no option instead of failing the turn (the embedded
// widget sends "none" on every turn, including Azure-circuit fallbacks).
assert.deepEqual(
	resolveFacetGeneration(
		{ provider: "workers-ai", model: "@cf/openai/gpt-oss-120b" },
		{ reasoningEffort: "none" },
	).turnConfig,
	{ maxOutputTokens: FACET_GENERATION_SETTINGS.maxOutputTokens },
);
assert.throws(
	() =>
		resolveFacetGeneration(
			{ provider: "workers-ai", model: "@cf/openai/gpt-oss-120b" },
			{ reasoningEffort: "low" },
		),
	/unsupported/,
);
assert.equal(
	resolveFacetGeneration({ ...terra, model: "unknown" }).resolved
		.reasoningEffort,
	null,
);

assert.deepEqual(
	resolveFacetGeneration(
		{ provider: "workers-ai", model: "cloudflare/auto" },
		{ reasoningEffort: "high" },
	).turnConfig,
	{
		maxOutputTokens: FACET_GENERATION_SETTINGS.maxOutputTokens,
		providerOptions: { cloudflareAutoRouter: { reasoningEffort: "high" } },
	},
);

const restrictedAzure = { ...terra, model: "gpt-6.1-sol" };
assert.throws(
	() => resolveFacetGeneration(restrictedAzure, { reasoningEffort: "none" }),
	/none is unsupported/,
);
assert.deepEqual(
	resolveFacetGeneration(
		restrictedAzure,
		{},
		{
			reasoningEffort: "low",
			maxOutputTokens: 128_000,
		},
	).turnConfig,
	{
		maxOutputTokens: 128_000,
		providerOptions: { azure: { reasoningEffort: "low" } },
	},
);
