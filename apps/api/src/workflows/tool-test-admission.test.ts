import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import "@tedix/db/test/register-mocked-d1-client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	budget: vi.fn(),
	find: vi.fn(),
	insert: vi.fn(),
	call: vi.fn(),
}));
// These cases fake each read; the combined read has its own database test.
vi.mock("@tedix/db/queries/billing/inference-reads", () => ({
	startInferenceReads: () => ({}),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/tools/output-inference", () => ({
	inferCatalogToolOutputSchemas: vi.fn(),
}));
vi.mock("../services/jev-judgment", () => ({
	executeJevJudgment: vi.fn().mockResolvedValue(null),
}));
vi.mock("../lib/mcp-client", () => ({ callMcpTool: mocks.call }));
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
	decryptSecret: async () => "org-provider-key",
}));
vi.mock("@tedix/db/queries/billing/provider-key-spend", async (original) => ({
	...(await original<object>()),
	sumProviderKeySpend: async () => ({ costUsd: 0 }),
}));
vi.mock("../services/runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("../services/data-residency", async (original) => ({
	...(await original<object>()),
	authorizeDataResidency: async () => null,
	authorizeRouteResidency: async () => null,
}));
vi.mock("@tedix/db/queries/provider-executions", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/provider-executions")>()),
	findProviderExecutionAdmission: mocks.find,
	buildProviderExecutionInsertStatement: mocks.insert,
}));
import { runToolTest } from "./tool-test-invocation";
import type { ToolTestType } from "./tool-test-params";

// No Workers AI binding: input generation must not depend on it.
const env = {
	DB: {},
	SECRETS_MASTER_KEY: "master",
	TEDIX_BILLING_SETTLEMENT_MODE: "external",
	AZURE_OPENAI_RESOURCE: "tedix-resource",
	AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	CF_AI_GATEWAY_TOKEN: "token",
};

const ownKey = {
	"key/anthropic": {
		name: "Anthropic",
		kind: "api_key",
		enabled: true,
		billing: "Own key",
		apiKey: { vendor: "anthropic", secretRef: "PROVIDER_ANTHROPIC_KEY" },
		chatProviders: ["anthropic"],
		models: { "eval-model": {} },
	},
};
const policy = (
	providers: Record<string, unknown>,
	extra: Partial<OrganizationRunnerPolicy> = {},
) =>
	({
		...platformRunnerPolicy,
		providers: { ...platformRunnerPolicy.providers, ...providers },
		...extra,
	}) as OrganizationRunnerPolicy;

const tool = {
	id: "tool-id",
	catalogAppId: "catalog-app-id",
	toolName: "get_order",
	description: "Fetch an order",
	inputSchema: {
		type: "object",
		properties: { id: { type: "string" } },
	},
	mcpEndpoint: "https://example.test/mcp",
	appName: "Orders",
};
const testTool = (testType: ToolTestType) =>
	runToolTest(
		env as CloudflareEnv,
		tool,
		1000,
		testType,
		"workflow-id",
		"platform-org",
	);

const requests: { url: string; headers: Headers }[] = [];
beforeEach(() => {
	vi.clearAllMocks();
	requests.length = 0;
	mocks.policy.mockResolvedValue(
		policy(ownKey, { sourceOrder: ["key/anthropic"] }),
	);
	mocks.find.mockResolvedValue(null);
	mocks.call.mockResolvedValue({
		success: true,
		latencyMs: 1,
		output: { status: "shipped" },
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
			content: [{ type: "text", text: JSON.stringify({ id: "order-42" }) }],
			stop_reason: "end_turn",
			usage: { input_tokens: 10, output_tokens: 5 },
		});
	});
});
afterEach(() => vi.unstubAllGlobals());

it("generates ai_eval input on the organization's own key without a Workers AI binding and records the payer", async () => {
	const result = await testTool("ai_eval");
	expect(result.inputUsed).toEqual({ id: "order-42" });
	expect(result.aiModel).toBe("anthropic/eval-model");
	expect(result.aiTokensUsed).toBe(15);
	expect(requests).toHaveLength(1);
	expect(requests[0]!.url).toContain("/anthropic/v1/messages");
	expect(requests[0]!.headers.get("x-api-key")).toBe("org-provider-key");
	expect(mocks.insert).toHaveBeenCalledTimes(1);
	expect(mocks.insert.mock.calls[0]![1]).toMatchObject({
		organizationId: "platform-org",
		provider: "anthropic",
		providerKeyId: "key/anthropic",
		billingReservationId: null,
	});
});

it("keeps the deterministic input and sends nothing when the organization has only Tedix-paid routes and credits are off", async () => {
	mocks.policy.mockResolvedValue(policy({}, { tedixCredits: "off" }));
	const result = await testTool("ai_eval");
	expect(mocks.call.mock.calls[0]?.[2]).toEqual({ id: expect.any(String) });
	expect(result.aiModel).toBeUndefined();
	expect(result.aiPromptUsed).toBeUndefined();
	expect(result.aiTokensUsed).toBeUndefined();
	expect(requests).toHaveLength(0);
	expect(mocks.insert).not.toHaveBeenCalled();
});

it("keeps programmatic tests off the model path", async () => {
	await testTool("programmatic");
	expect(mocks.call.mock.calls[0]?.[2]).toEqual({ id: expect.any(String) });
	expect(requests).toHaveLength(0);
	expect(mocks.insert).not.toHaveBeenCalled();
});
