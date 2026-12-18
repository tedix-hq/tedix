import { describe, expect, it } from "vite-plus/test";

import { organizationModelCatalog } from "./runner-providers";
import { orderedProviders } from "./runner-provider-order";
import { providerKeyPlan, routeOffered } from "./runner-provider-resolution";
import {
	ModelCatalogConfigSchema,
	payerFallbackPolicy,
} from "../schemas/model-catalog-config";
import type { ModelCatalogConfig } from "../schemas/model-catalog-config";
import type { RunnerProviders } from "../schemas/runner-policy";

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
	const entry = (
		provider: "azure-openai" | "aws-bedrock",
		modelId: string,
	) => ({
		ref: `${provider}/${modelId}`,
		provider,
		modelId,
		label: modelId,
		reasoning: false,
		tier: "balanced" as const,
		imageInput: "unknown" as const,
		governance: {
			weightAccess: "closed-weights" as const,
			residencyControl: "customer-provider" as const,
			routingMode: "fixed" as const,
		},
		lifecycle: "active" as const,
	});
	const catalog: ModelCatalogConfig = {
		version: 1,
		entries: [
			entry("azure-openai", "gpt-6.1-terra"),
			entry("aws-bedrock", "us.amazon.nova-micro-v1:0"),
		],
		fallback: { version: 1, maxTransitions: 1, ladder: {} },
	};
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
	const ref = "aws-bedrock/us.amazon.nova-micro-v1:0";
	const tedix = "azure-openai/gpt-6.1-terra";

	it("keeps an own key on its own provider unless the organization allows Tedix included", () => {
		const own = organizationModelCatalog(catalog, ownedProviders);
		expect(own.entries.map((e) => [e.ref, e.payer])).toEqual([
			[tedix, "tedix"],
			[ref, "tenant"],
		]);
		expect(payerFallbackPolicy(own.fallback, own).ladder[ref]).toBeUndefined();
		const allowed = organizationModelCatalog(catalog, ownedProviders, {
			providerFallback: "tedix_included",
		});
		expect(payerFallbackPolicy(allowed.fallback, allowed).ladder[ref]).toEqual([
			tedix,
		]);
	});

	it("never lets a Tedix-paid call move to an own key and ignores the choice while credits are off", () => {
		const allowed = organizationModelCatalog(catalog, ownedProviders, {
			providerFallback: "tedix_included",
		});
		const ladder = payerFallbackPolicy(
			{ version: 1, maxTransitions: 1, ladder: { [tedix]: [ref] } },
			allowed,
		).ladder;
		expect(ladder[tedix]).toBeUndefined();
		const off = organizationModelCatalog(catalog, ownedProviders, {
			providerFallback: "tedix_included",
			tedixCredits: "off",
		});
		expect(off.providerFallback).toBe("own_only");
	});
});

describe("organizationModelCatalog size limits", () => {
	const catalog: ModelCatalogConfig = {
		version: 1,
		entries: [
			{
				ref: "azure-openai/gpt-6.1-terra",
				provider: "azure-openai",
				modelId: "gpt-6.1-terra",
				label: "gpt-6.1-terra",
				reasoning: false,
				tier: "balanced",
				imageInput: "unknown",
				governance: {
					weightAccess: "closed-weights",
					residencyControl: "customer-provider",
					routingMode: "fixed",
				},
				lifecycle: "active",
			},
		],
		fallback: { version: 1, maxTransitions: 0, ladder: {} },
	};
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

	it("stays within 256 entries for seven gateways of 40 models", () => {
		const providers = Object.fromEntries(
			Array.from({ length: 7 }, (_, i) => [
				`gateway/g${i}`,
				gateway(`Gateway ${i}`, named(40, "model")),
			]),
		) as unknown as RunnerProviders;
		const result = organizationModelCatalog(catalog, providers);
		expect(result.entries.length).toBe(256);
		expect(() => ModelCatalogConfigSchema.parse(result)).not.toThrow();
	});

	it("shortens the label of a gateway model with a 190-character id", () => {
		const model = "m".repeat(190);
		const providers = {
			"gateway/long": gateway("Long gateway", [model]),
		} as unknown as RunnerProviders;
		const result = organizationModelCatalog(catalog, providers);
		const entry = result.entries.find((e) => e.provider === "gateway");
		expect(entry?.label.length).toBe(200);
		expect(() => ModelCatalogConfigSchema.parse(result)).not.toThrow();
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
		expect(plan({ pin: "key/gone" }).pinProblem).toContain("key/gone");
	});
});
