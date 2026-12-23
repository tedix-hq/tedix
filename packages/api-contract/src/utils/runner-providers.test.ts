import { describe, expect, it } from "vite-plus/test";

import { organizationModelCatalog } from "./runner-providers";
import { orderedProviders } from "./runner-provider-order";
import {
	effectiveProviders,
	providerKeyPlan,
	routeOffered,
} from "./runner-provider-resolution";
import {
	ModelCatalogConfigSchema,
	payerFallbackPolicy,
} from "../schemas/model-catalog-config";
import { PLATFORM_DEFAULT_MODEL_REF as tedix } from "../schemas/model-catalog";
import { modelCatalogConfig, modelCatalogEntry } from "../test/model-catalog";
import type { RunnerProviders } from "../schemas/runner-policy";

it("keeps the launcher model for local chat unless its provider is disabled", () => {
	const ref = "local-openai/qwen2.5:0.5b";
	const catalog = modelCatalogConfig([modelCatalogEntry(ref)]);
	const defaults = effectiveProviders(null);
	expect(organizationModelCatalog(catalog, defaults).entries).toMatchObject([
		{ ref, payer: "tenant" },
	]);
	expect(
		organizationModelCatalog(catalog, {
			...defaults,
			tedi: { ...defaults.tedi!, enabled: false },
		}).entries,
	).toEqual([]);
});

const providers = {
	codex: {
		name: "Codex",
		enabled: true,
		efforts: ["low", "medium", "high"],
		models: {},
	},
} as unknown as RunnerProviders;

describe("routeOffered", () => {
	it("never offers an effort the provider no longer lists", () => {
		const route = { tool: "codex", model: "gpt-6.2" };
		expect(routeOffered(providers, { ...route, effort: "max" })).toBe(false);
		expect(routeOffered(providers, { ...route, effort: "high" })).toBe(true);
		expect(routeOffered(providers, { ...route, effort: "model-default" })).toBe(
			true,
		);
	});
});

describe("fallback payers", () => {
	const ref = "aws-bedrock/us.amazon.nova-micro-v1:0";
	const catalog = modelCatalogConfig(
		[modelCatalogEntry(tedix), modelCatalogEntry(ref)],
		{ fallback: { version: 1, maxTransitions: 1, ladder: {} } },
	);
	const ownedProviders = {
		azure: {
			name: "Azure",
			kind: "included",
			enabled: true,
			chatProviders: ["azure-openai"],
			models: {},
		},
		"key/aws-bedrock": {
			name: "Team Bedrock",
			kind: "api_key",
			enabled: true,
			chatProviders: ["aws-bedrock"],
			apiKey: { vendor: "aws-bedrock" },
			models: { "us.amazon.nova-micro-v1:0": {} },
		},
	} as unknown as RunnerProviders;

	it("allows fallback only from an own key to Tedix with permission and credits", () => {
		const own = organizationModelCatalog(catalog, ownedProviders);
		expect(
			Object.fromEntries(own.entries.map((e) => [e.ref, e.payer])),
		).toEqual({
			[tedix]: "tedix",
			[ref]: "tenant",
		});
		expect(payerFallbackPolicy(own.fallback, own).ladder[ref]).toBeUndefined();
		const allowed = organizationModelCatalog(catalog, ownedProviders, {
			providerFallback: "tedix_included",
		});
		const ladder = payerFallbackPolicy(
			{ ...allowed.fallback, ladder: { [tedix]: [ref] } },
			allowed,
		).ladder;
		expect(ladder[ref]).toEqual([tedix]);
		expect(ladder[tedix]).toBeUndefined();
		const off = organizationModelCatalog(catalog, ownedProviders, {
			providerFallback: "tedix_included",
			tedixCredits: "off",
		});
		expect(payerFallbackPolicy(off.fallback, off).ladder[ref]).toBeUndefined();
	});
});

describe("organizationModelCatalog size limits", () => {
	const catalog = modelCatalogConfig([modelCatalogEntry(tedix)]);
	const gateway = (name: string, models: string[]) => ({
		name,
		kind: "gateway",
		enabled: true,
		gateway: {
			type: "openai-compatible",
			baseUrl: "https://llm.example.com/v1",
			keySecretRef: "GATEWAY_KEY",
		},
		models: Object.fromEntries(models.map((model) => [model, {}])),
	});
	const named = (count: number, prefix: string) =>
		Array.from({ length: count }, (_, i) => `${prefix}-${i}`);

	it("fills a valid catalog without losing long gateway model IDs to label limits", () => {
		const model = "m".repeat(190);
		const providers = Object.fromEntries(
			Array.from({ length: 7 }, (_, i) => [
				`gateway/g${i}`,
				gateway(`Gateway ${i}`, [model, ...named(39, "model")]),
			]),
		) as unknown as RunnerProviders;
		const { entries } = ModelCatalogConfigSchema.parse(
			organizationModelCatalog(catalog, providers),
		);
		expect(entries).toHaveLength(256);
		expect(entries.map((e) => e.ref)).toContain(`gateway/g0/${model}`);
	});

	it("lists a turned-on model after 60 hidden ones on an own key and a gateway", () => {
		const hidden = Object.fromEntries(
			named(60, "hidden").map((model) => [model, { hidden: true }]),
		);
		const models = { ...hidden, "turned-on": {} };
		const providers = {
			"key/aws-bedrock": {
				name: "Team Bedrock",
				kind: "api_key",
				enabled: true,
				chatProviders: ["aws-bedrock"],
				apiKey: { vendor: "aws-bedrock" },
				models,
			},
			"gateway/lab": { ...gateway("Lab", []), models },
		} as unknown as RunnerProviders;
		const result = organizationModelCatalog(catalog, providers);
		expect(result.entries.map((e) => e.ref)).toContain("aws-bedrock/turned-on");
		expect(result.entries.map((e) => e.ref)).toContain("gateway/lab/turned-on");
	});
});

describe("providerKeyPlan", () => {
	const model = "us.amazon.nova-micro-v1:0";
	const key = (models: Record<string, { hidden?: boolean }>) => ({
		name: "Bedrock",
		kind: "api_key",
		enabled: true,
		apiKey: { vendor: "aws-bedrock" },
		models,
	});
	const keys = {
		"key/aws-bedrock": key({ [model]: { hidden: true } }),
		"key/aws-bedrock-a": key({}),
		"key/aws-bedrock-b": key({ [model]: {} }),
		"key/aws-bedrock-c": key({ [model]: {} }),
	} as unknown as RunnerProviders;
	const plan = (
		extra: Partial<Parameters<typeof providerKeyPlan>[0]> = {},
		sourceOrder = ["key/aws-bedrock-c"],
	) =>
		providerKeyPlan({
			providers: Object.fromEntries(orderedProviders(keys, sourceOrder)),
			vendor: "aws-bedrock",
			model,
			tedixAccount: true,
			...extra,
		});

	it("tries keys that offer the model in source order, then the rest, and a key that hides it last", () => {
		expect(plan().keys.map((k) => k.id)).toEqual([
			"key/aws-bedrock-c",
			"key/aws-bedrock-b",
			"key/aws-bedrock-a",
			"key/aws-bedrock",
		]);
	});

	it("stops with own providers only and falls back to Tedix only when allowed", () => {
		expect(plan().exhausted).toBe("stop");
		expect(
			plan({ policy: { providerFallback: "tedix_included" } }).exhausted,
		).toBe("tedix");
		expect(
			plan({
				policy: { providerFallback: "tedix_included", tedixCredits: "off" },
			}).exhausted,
		).toBe("stop");
		expect(
			plan({
				policy: { providerFallback: "tedix_included" },
				tedixAccount: false,
			}).exhausted,
		).toBe("stop");
	});

	it("keeps a pin on its one key, even when that key hides the model", () => {
		const pinned = plan({
			pin: "key/aws-bedrock",
			policy: { providerFallback: "tedix_included" },
		});
		expect(pinned.keys.map((k) => k.id)).toEqual(["key/aws-bedrock"]);
		expect(pinned.exhausted).toBe("stop");
		expect(plan({ pin: "key/gone" })).toMatchObject({
			keys: [],
			exhausted: "stop",
			pinProblem: expect.any(String),
		});
	});
});
