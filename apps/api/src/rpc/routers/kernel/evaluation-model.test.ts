import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-providers";
import { generateText, jsonSchema } from "ai";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	budget: vi.fn(),
	find: vi.fn(),
	insert: vi.fn(),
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
	sumProviderKeySpend: async () => ({ costUsd: 0 }),
}));
vi.mock("../../../services/runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("../../../services/data-residency", async (original) => ({
	...(await original<object>()),
	authorizeDataResidency: async () => null,
	authorizeRouteResidency: async () => null,
}));
vi.mock("@tedix/db/queries/provider-executions", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/provider-executions")>()),
	findProviderExecutionAdmission: mocks.find,
	buildProviderExecutionInsertStatement: mocks.insert,
}));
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
