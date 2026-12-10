import { describe, expect, it } from "vite-plus/test";
import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
} from "../schemas/runner-policy";
import { modelCatalogConfig, modelCatalogEntry } from "../test/model-catalog";
import { ModelCatalogEntrySchema } from "../schemas/model-catalog";
import {
	catalogProviders,
	gatewayForModelRef,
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

	it("offers an enabled gateway's listed models in chat, as valid catalog entries", () => {
		const catalog = modelCatalogConfig([
			modelCatalogEntry("azure-openai/terra"),
		]);
		const withGateway = {
			...providers,
			"gateway/team-gw": {
				name: "Team gateway",
				kind: "gateway" as const,
				enabled: true,
				billing: "Your own gateway",
				gateway: {
					type: "cloudflare-ai-gateway" as const,
					accountId: "acct",
					gatewayId: "team",
					tokenSecretRef: "GATEWAY_TEAM_GW_KEY",
				},
				efforts: [],
				models: { "workers-ai/@cf/meta/llama-3.1-8b-instruct": {} },
			},
		};
		const [, entry] = organizationModelCatalog(catalog, withGateway).entries;
		expect(ModelCatalogEntrySchema.parse(entry)).toMatchObject({
			ref: "gateway/team-gw/workers-ai/@cf/meta/llama-3.1-8b-instruct",
			provider: "gateway",
			gatewayBaseUrl: "https://gateway.ai.cloudflare.com/v1/acct/team/compat",
		});
		expect(gatewayForModelRef(withGateway, entry!.ref)?.model).toBe(
			"workers-ai/@cf/meta/llama-3.1-8b-instruct",
		);
		withGateway["gateway/team-gw"].enabled = false;
		expect(organizationModelCatalog(catalog, withGateway).entries).toHaveLength(
			1,
		);
		expect(gatewayForModelRef(withGateway, entry!.ref)).toBeNull();
	});

	it("adds the models an enabled own key lists to chat, once each", () => {
		const catalog = modelCatalogConfig([
			modelCatalogEntry("aws-bedrock/us.anthropic.claude-sonnet-4-6"),
		]);
		const withKey = {
			...providers,
			"key/aws-bedrock": {
				name: "Amazon Bedrock key",
				kind: "api_key" as const,
				enabled: true,
				billing: "Your own AWS account",
				apiKey: {
					vendor: "aws-bedrock" as const,
					secretRef: "PROVIDER_AWS_BEDROCK_KEY",
					accountId: "123456789012",
					region: "us-east-1",
				},
				chatProviders: ["aws-bedrock" as const],
				efforts: [],
				models: {
					"us.anthropic.claude-sonnet-4-6": {},
					"us.amazon.nova-micro-v1:0": {},
				},
			},
		};
		const refs = organizationModelCatalog(catalog, withKey).entries.map(
			(entry) => ModelCatalogEntrySchema.parse(entry).ref,
		);
		expect(refs).toEqual([
			"aws-bedrock/us.anthropic.claude-sonnet-4-6",
			"aws-bedrock/us.amazon.nova-micro-v1:0",
		]);
		withKey["key/aws-bedrock"].enabled = false;
		expect(
			organizationModelCatalog(catalog, withKey).entries.map((e) => e.ref),
		).toEqual(["aws-bedrock/us.anthropic.claude-sonnet-4-6"]);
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
