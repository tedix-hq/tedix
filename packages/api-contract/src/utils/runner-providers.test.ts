import { describe, expect, it } from "vite-plus/test";

import { organizationModelCatalog, routeOffered } from "./runner-providers";
import { payerFallbackPolicy } from "../schemas/model-catalog-config";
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
