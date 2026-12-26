import "@tedix/db/test/register-mocked-d1-client";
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
// These cases fake each read; the combined read has its own database test.
vi.mock("@tedix/db/queries/billing/inference-reads", () => ({
	startInferenceReads: () => ({}),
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

const bareEnv = {
	DB: {},
	SECRETS_MASTER_KEY: "master",
	TEDIX_BILLING_SETTLEMENT_MODE: "external",
} as unknown as KernelEnv;
const env = {
	...bareEnv,
	AZURE_OPENAI_RESOURCE: "tedix-resource",
	AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	CF_AI_GATEWAY_TOKEN: "token",
};
const admit = (pin?: string, runtime: KernelEnv = env) =>
	admitEvaluationModel(runtime, { organizationId: "org-a" }, pin);
const gatewayPin = "gateway/own/gw-model";
const azurePin = "azure-openai/gpt-5.6-luna";

const policy = (
	models: Record<string, { hidden?: boolean }> = { "eval-model": {} },
) =>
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

const fetchModel =
	vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("fetch", fetchModel);
	mocks.policy.mockResolvedValue(policy());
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
});
afterEach(() => vi.unstubAllGlobals());

it("runs an evaluation on the organization's own key and records it as tenant-paid", async () => {
	fetchModel.mockResolvedValueOnce(
		Response.json({
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "eval-model",
			content: [
				{ type: "tool_use", id: "call_1", name: "list_items", input: {} },
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 10, output_tokens: 5 },
		}),
	);
	const selected = await admit();
	await expectTenantPaidToolCall(selected!.model, {
		provider: "anthropic",
		requestModel: "eval-model",
		providerKeyId: "key/anthropic",
	});
	const [url, init] = fetchModel.mock.calls[0]!;
	const headers = new Headers(init.headers);
	expect(String(url)).toContain("/anthropic/v1/messages");
	expect(headers.get("x-api-key")).toBe("org-anthropic-key");
	expect(JSON.parse(headers.get("cf-aig-metadata")!)).toMatchObject({
		orgId: "org-a",
		source: "evaluation",
	});
	expect(mocks.residency).toHaveBeenCalledWith(expect.anything(), "org-a");
});

it("keeps a calibration pin and refuses hidden, unserved or adaptive pins", async () => {
	await expect(admit(azurePin)).resolves.toMatchObject({ modelRef: azurePin });
	mocks.policy.mockResolvedValue({ ...policy(), tedixCredits: "off" });
	await expect(admit(azurePin)).resolves.toBeNull();
	mocks.policy.mockResolvedValue(policy({ "eval-model": { hidden: true } }));
	await expect(admit("anthropic/eval-model")).resolves.toBeNull();
	await expect(admit("cloudflare/auto")).resolves.toBeNull();
	expect(mocks.insert).not.toHaveBeenCalled();
});

const gatewayPolicy = (
	options: {
		hidden?: boolean;
		limit?: number;
		order?: "gateway-first" | "key-first";
	} = {},
) => {
	const base = policy();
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

const callModel = (model: Parameters<typeof generateText>[0]["model"]) =>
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

async function expectTenantPaidToolCall(
	model: Parameters<typeof generateText>[0]["model"],
	route: { provider: string; providerKeyId: string; requestModel?: string },
) {
	const result = await callModel(model);
	expect(result.toolCalls.map((call) => call.toolName)).toEqual(["list_items"]);
	expect(fetchModel).toHaveBeenCalledTimes(1);
	expect(mocks.insert).toHaveBeenCalledTimes(1);
	expect(mocks.insert.mock.calls[0]![1]).toMatchObject({
		organizationId: "org-a",
		settlementMode: "external",
		billingReservationId: null,
		...route,
	});
}

it("runs a pinned evaluation on the organization's own gateway and records it as tenant-paid", async () => {
	mocks.policy.mockResolvedValue(gatewayPolicy({ order: "key-first" }));
	fetchModel.mockResolvedValueOnce(
		Response.json({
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
		}),
	);
	const selected = await admit(gatewayPin, bareEnv);
	expect(selected?.modelRef).toBe(gatewayPin);
	await expectTenantPaidToolCall(selected!.model, {
		provider: "tenant",
		providerKeyId: "gateway/own",
	});
	expect(String(fetchModel.mock.calls[0]![0])).toBe(
		"https://gateway.example.com/v1/chat/completions",
	);
});

it("follows Providers source order when no model is pinned", async () => {
	mocks.policy.mockResolvedValue(gatewayPolicy());
	await expect(admit()).resolves.toMatchObject({ modelRef: gatewayPin });
	mocks.policy.mockResolvedValue(gatewayPolicy({ order: "key-first" }));
	await expect(admit()).resolves.toMatchObject({
		modelRef: "anthropic/eval-model",
	});
});

it("refuses a hidden gateway pin", async () => {
	mocks.policy.mockResolvedValue(gatewayPolicy({ hidden: true }));
	await expect(admit(gatewayPin, bareEnv)).resolves.toBeNull();
});

it("blocks a gateway call at its monthly spend cap", async () => {
	mocks.policy.mockResolvedValue(gatewayPolicy({ limit: 5 }));
	mocks.spend.mockResolvedValue({ costUsd: 5 });
	const capped = await admit(gatewayPin, bareEnv);
	await expect(callModel(capped!.model)).rejects.toThrow(
		"provider_spend_limit_reached",
	);
	expect(fetchModel).not.toHaveBeenCalled();
	expect(mocks.insert).not.toHaveBeenCalled();
});

it.each([
	{ route: "own key", policy: policy(), pin: undefined, runtime: env },
	{
		route: "own gateway",
		policy: gatewayPolicy(),
		pin: gatewayPin,
		runtime: bareEnv,
	},
])(
	"blocks the $route call when the organization's EU route is unverified",
	async ({ policy, pin, runtime }) => {
		mocks.policy.mockResolvedValue(policy);
		mocks.residency.mockResolvedValue({ organizationId: "org-a", mode: "eu" });
		const selected = await admit(pin, runtime);
		await expect(callModel(selected!.model)).rejects.toThrow(
			"Inference blocked by billing policy: eu_provider_pool_required",
		);

		expect(fetchModel).not.toHaveBeenCalled();
		expect(mocks.insert).not.toHaveBeenCalled();
	},
);
