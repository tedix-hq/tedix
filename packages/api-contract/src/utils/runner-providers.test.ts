import { describe, expect, it } from "vite-plus/test";
import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
} from "../schemas/runner-policy";
import { modelCatalogConfig, modelCatalogEntry } from "../test/model-catalog";
import {
	catalogProviders,
	organizationModelCatalog,
	priceListAccount,
	priceListCandidates,
} from "./runner-providers";

const providers = platformRunnerPolicy.providers!;

describe("runner providers in the policy", () => {
	it("accepts the platform seed and rejects raw keys and long good-at lines", () => {
		expect(
			organizationRunnerPolicySchema.safeParse(platformRunnerPolicy).success,
		).toBe(true);
		const withKey = (secretRef: string, goodAt = "ok") => ({
			...platformRunnerPolicy,
			providers: {
				x: {
					name: "X",
					kind: "api_key",
					enabled: true,
					billing: "b",
					efforts: [],
					apiKey: { vendor: "anthropic", secretRef },
					models: { m: { goodAt } },
				},
			},
		});
		const valid = (policy: unknown) =>
			organizationRunnerPolicySchema.safeParse(policy).success;
		expect(valid(withKey("ANTHROPIC_API_KEY"))).toBe(true);
		expect(valid(withKey("sk-live-123"))).toBe(false);
		expect(valid(withKey("ANTHROPIC_API_KEY", "x".repeat(161)))).toBe(false);
		// Settings must match the kind.
		const { apiKey: _key, ...bare } = withKey("ANTHROPIC_API_KEY").providers.x;
		expect(valid({ ...platformRunnerPolicy, providers: { x: bare } })).toBe(
			false,
		);
	});

	it("narrows chat to enabled providers and hides hidden models", () => {
		const catalog = modelCatalogConfig(
			[
				modelCatalogEntry("azure-openai/terra"),
				modelCatalogEntry("aws-bedrock/opus"),
				modelCatalogEntry("workers-ai/@cf/kimi"),
			],
			{
				fallback: {
					version: 1,
					maxTransitions: 1,
					ladder: { "azure-openai/terra": ["aws-bedrock/opus"] },
				},
				defaults: { personChatModelRef: "aws-bedrock/opus" },
			},
		);
		const edited = structuredClone(providers);
		edited["opencode/amazon-bedrock"]!.enabled = false;
		edited["workers-ai"]!.models["@cf/kimi"] = { hidden: true };
		const narrowed = organizationModelCatalog(catalog, edited);
		expect(narrowed.entries.map((entry) => [entry.ref, entry.hidden])).toEqual([
			["azure-openai/terra", undefined],
			["workers-ai/@cf/kimi", true],
		]);
		expect(narrowed.fallback.ladder).toEqual({ "azure-openai/terra": [] });
		expect(narrowed.defaults).toEqual({});
		expect([...catalogProviders(narrowed)]).toEqual([
			"azure-openai",
			"workers-ai",
		]);
		expect(
			organizationModelCatalog(catalog, providers).entries.map((e) => e.ref),
		).toEqual(catalog.entries.map((e) => e.ref));
	});

	it("prices from the provider's price list", () => {
		expect(priceListCandidates(providers, "codex")).toEqual([
			"codex",
			"openai",
			"azure-openai",
		]);
		expect(priceListCandidates(providers, "amazon-bedrock")).toEqual([
			"amazon-bedrock",
			"aws-bedrock",
		]);
		expect(
			priceListCandidates(providers, "opencode", "opencode/azure/gpt-6.2-sol"),
		).toEqual(["opencode", "azure-openai", "openai"]);
		const edited = structuredClone(providers);
		edited["opencode/amazon-bedrock"]!.priceList = {
			provider: "aws-bedrock",
			account: "111111111111",
		};
		expect(priceListAccount(edited, "aws-bedrock")).toBe("111111111111");
	});
});
