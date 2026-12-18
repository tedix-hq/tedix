import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { generateText, jsonSchema } from "ai";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	budget: vi.fn(),
	find: vi.fn(),
	insert: vi.fn(),
	spend: vi.fn(),
	residency: vi.fn(),
}));
vi.mock("@tedix/db/queries/model-catalog", async () => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	const catalog = modelCatalogConfig([
		modelCatalogEntry("azure-openai/gpt-5.6-luna"),
	]);
	return {
		getPublishedModelCatalog: async () => catalog,
		getModelCatalogConfig: async () => catalog,
	};
});
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: mocks.policy,
	getOrganizationProviders: async () =>
		effectiveProviders(await mocks.policy()),
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "org-anthropic-key",
}));
vi.mock("@tedix/db/queries/billing/provider-key-spend", async (original) => ({
	...(await original<object>()),
	sumProviderKeySpend: mocks.spend,
}));
vi.mock("../../../services/runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<object>()),
	getOrganizationResidencyPolicy: mocks.residency,
	listResidencyProviders: async () => [],
}));
vi.mock("@tedix/db/queries/provider-executions", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/provider-executions")>()),
	findProviderExecutionAdmission: mocks.find,
	buildProviderExecutionInsertStatement: mocks.insert,
}));
import { resetResidencyPolicyCache } from "../../../services/data-residency";
import { admitEvaluationModel, type KernelEnv } from "./llm";

const env = {
	DB: {},
	SECRETS_MASTER_KEY: "master",
	TEDIX_BILLING_SETTLEMENT_MODE: "external",
	AZURE_OPENAI_RESOURCE: "tedix-resource",
	AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	CF_AI_GATEWAY_TOKEN: "token",
} as unknown as KernelEnv;

const policy = (models: Record<string, { hidden?: boolean }>) =>
	({
		...platformRunnerPolicy,
		sourceOrder: ["key/anthropic"],
		providers: {
			...platformRunnerPolicy.providers,
			"key/anthropic": {
				name: "Anthropic",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				apiKey: { vendor: "anthropic", secretRef: "PROVIDER_ANTHROPIC_KEY" },
				chatProviders: ["anthropic"],
				models,
			},
		},
	}) as OrganizationRunnerPolicy;

const requests: { url: string; headers: Headers }[] = [];
beforeEach(() => {
	vi.clearAllMocks();
	requests.length = 0;
	mocks.policy.mockResolvedValue(policy({ "eval-model": {} }));
	mocks.find.mockResolvedValue(null);
	mocks.spend.mockResolvedValue({ costUsd: 0 });
	resetResidencyPolicyCache();
	mocks.residency.mockResolvedValue({
		organizationId: "org-a",
		mode: "unrestricted",
	});
	mocks.budget.mockImplementation(async (input) => ({
		allowed: true,
		settlementMode: input.request.settlementMode,
		reservationId: null,
		expiresAt: null,
		estimatedCredits: null,
	}));
	mocks.insert.mockImplementation(async (_db, row) => {
		mocks.find.mockResolvedValue(row);
	});
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		requests.push({ url: String(url), headers: new Headers(init.headers) });
		return Response.json({
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "eval-model",
			content: [
				{ type: "tool_use", id: "call_1", name: "list_items", input: {} },
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 10, output_tokens: 5 },
		});
	});
});
afterEach(() => vi.unstubAllGlobals());

it("runs an evaluation on the organization's own key and records it as tenant-paid", async () => {
	const selected = await admitEvaluationModel(env, { organizationId: "org-a" });
	expect(selected?.modelRef).toBe("anthropic/eval-model");
	const result = await generateText({
		model: selected!.model,
		prompt: "List the items.",
		tools: {
			list_items: {
				description: "List items",
				inputSchema: jsonSchema({ type: "object", properties: {} }),
			},
		},
	});
	expect(result.toolCalls.map((call) => call.toolName)).toEqual(["list_items"]);
	expect(mocks.insert).toHaveBeenCalledTimes(1);
	expect(mocks.insert.mock.calls[0]![1]).toMatchObject({
		organizationId: "org-a",
		provider: "anthropic",
		requestModel: "eval-model",
		providerKeyId: "key/anthropic",
		settlementMode: "external",
		billingReservationId: null,
	});
	expect(requests).toHaveLength(1);
	expect(requests[0]!.url).toContain("/anthropic/v1/messages");
	expect(requests[0]!.headers.get("x-api-key")).toBe("org-anthropic-key");
	expect(
		JSON.parse(requests[0]!.headers.get("cf-aig-metadata")!),
	).toMatchObject({ orgId: "org-a", source: "evaluation" });
	expect(requests.some(({ url }) => url.includes("azure"))).toBe(false);
	expect(mocks.residency).toHaveBeenCalledWith(expect.anything(), "org-a");
});

it("sends no own-key evaluation request when the organization's EU route is unverified", async () => {
	mocks.residency.mockResolvedValue({ organizationId: "org-a", mode: "eu" });
	const selected = await admitEvaluationModel(env, { organizationId: "org-a" });
	await expect(
		generateText({ model: selected!.model, prompt: "List the items." }),
	).rejects.toThrow(
		"Inference blocked by billing policy: eu_provider_pool_required",
	);
	expect(requests).toHaveLength(0);
	expect(mocks.insert).not.toHaveBeenCalled();
});

it("keeps a calibration pin and refuses hidden, unserved or adaptive pins", async () => {
	await expect(
		admitEvaluationModel(
			env,
			{ organizationId: "org-a" },
			"azure-openai/gpt-5.6-luna",
		),
	).resolves.toMatchObject({ modelRef: "azure-openai/gpt-5.6-luna" });
	mocks.policy.mockResolvedValue({
		...policy({ "eval-model": {} }),
		tedixCredits: "off",
	});
	await expect(
		admitEvaluationModel(
			env,
			{ organizationId: "org-a" },
			"azure-openai/gpt-5.6-luna",
		),
	).resolves.toBeNull();
	mocks.policy.mockResolvedValue(policy({ "eval-model": { hidden: true } }));
	await expect(
		admitEvaluationModel(
			env,
			{ organizationId: "org-a" },
			"anthropic/eval-model",
		),
	).resolves.toBeNull();
	await expect(
		admitEvaluationModel(env, { organizationId: "org-a" }, "cloudflare/auto"),
	).resolves.toBeNull();
	expect(mocks.insert).not.toHaveBeenCalled();
});

const gatewayPolicy = (
	options: {
		hidden?: boolean;
		limit?: number;
		order?: "gateway-first" | "key-first";
	} = {},
) => {
	const base = policy({ "eval-model": {} });
	const gateway = {
		name: "Own gateway",
		kind: "gateway" as const,
		enabled: true,
		billing: "Own gateway",
		gateway: {
			type: "openai-compatible" as const,
			baseUrl: "https://gateway.example.com/v1",
			keySecretRef: "OWN_GATEWAY_KEY",
		},
		models: { "gw-model": { hidden: options.hidden } },
		monthlySpendLimitUsd: options.limit,
	};
	return {
		...base,
		sourceOrder:
			options.order === "key-first"
				? ["key/anthropic", "gateway/own"]
				: ["gateway/own", "key/anthropic"],
		providers: { ...base.providers, "gateway/own": gateway },
	} as OrganizationRunnerPolicy;
};

// No platform Azure or Workers AI settings: only the gateway can run it.
const bareEnv = {
	DB: {},
	SECRETS_MASTER_KEY: "master",
	TEDIX_BILLING_SETTLEMENT_MODE: "external",
} as unknown as KernelEnv;

const gatewayCall = (model: Parameters<typeof generateText>[0]["model"]) =>
	generateText({
		model,
		prompt: "List the items.",
		tools: {
			list_items: {
				description: "List items",
				inputSchema: jsonSchema({ type: "object", properties: {} }),
			},
		},
	});

const gatewayReply = () =>
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		requests.push({ url: String(url), headers: new Headers(init.headers) });
		return Response.json({
			id: "chatcmpl-1",
			object: "chat.completion",
			model: "gw-model",
			choices: [
				{
					index: 0,
					finish_reason: "tool_calls",
					message: {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "list_items", arguments: "{}" },
							},
						],
					},
				},
			],
			usage: { prompt_tokens: 10, completion_tokens: 5 },
		});
	});

it("runs a pinned evaluation on the organization's own gateway and records it as tenant-paid", async () => {
	mocks.policy.mockResolvedValue(gatewayPolicy());
	gatewayReply();
	const selected = await admitEvaluationModel(
		bareEnv,
		{ organizationId: "org-a" },
		"gateway/own/gw-model",
	);
	expect(selected?.modelRef).toBe("gateway/own/gw-model");
	const result = await gatewayCall(selected!.model);
	expect(result.toolCalls.map((call) => call.toolName)).toEqual(["list_items"]);
	expect(requests.map(({ url }) => url)).toEqual([
		"https://gateway.example.com/v1/chat/completions",
	]);
	expect(mocks.insert).toHaveBeenCalledTimes(1);
	expect(mocks.insert.mock.calls[0]![1]).toMatchObject({
		organizationId: "org-a",
		provider: "tenant",
		providerKeyId: "gateway/own",
		settlementMode: "external",
		billingReservationId: null,
	});
});

it("follows Providers source order when no model is pinned", async () => {
	mocks.policy.mockResolvedValue(gatewayPolicy());
	await expect(
		admitEvaluationModel(env, { organizationId: "org-a" }),
	).resolves.toMatchObject({ modelRef: "gateway/own/gw-model" });
	mocks.policy.mockResolvedValue(gatewayPolicy({ order: "key-first" }));
	await expect(
		admitEvaluationModel(env, { organizationId: "org-a" }),
	).resolves.toMatchObject({ modelRef: "anthropic/eval-model" });
});

it("refuses a hidden, capped or residency-disallowed gateway route", async () => {
	const pin = "gateway/own/gw-model";
	mocks.policy.mockResolvedValue(gatewayPolicy({ hidden: true }));
	await expect(
		admitEvaluationModel(bareEnv, { organizationId: "org-a" }, pin),
	).resolves.toBeNull();

	gatewayReply();
	mocks.policy.mockResolvedValue(gatewayPolicy({ limit: 5 }));
	mocks.spend.mockResolvedValue({ costUsd: 5 });
	const capped = await admitEvaluationModel(
		bareEnv,
		{ organizationId: "org-a" },
		pin,
	);
	await expect(gatewayCall(capped!.model)).rejects.toThrow();

	mocks.spend.mockResolvedValue({ costUsd: 0 });
	resetResidencyPolicyCache();
	mocks.residency.mockResolvedValue({ organizationId: "org-a", mode: "eu" });
	const regional = await admitEvaluationModel(
		bareEnv,
		{ organizationId: "org-a" },
		pin,
	);
	await expect(gatewayCall(regional!.model)).rejects.toThrow(
		"Inference blocked by billing policy: eu_provider_pool_required",
	);

	expect(requests).toHaveLength(0);
	expect(mocks.insert).not.toHaveBeenCalled();
});
