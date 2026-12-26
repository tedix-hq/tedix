import "@tedix/db/test/register-mocked-d1-client";
import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
import {
	describe,
	it,
	expect,
	vi,
	beforeEach,
	afterEach,
} from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	pool: vi.fn(),
	secret: vi.fn(),
	decrypt: vi.fn(),
	budget: vi.fn(),
	receipt: vi.fn(),
	sent: vi.fn(),
	rate: vi.fn(),
	persisted: null as Record<string, unknown> | null,
}));
// These cases fake each read; the combined read has its own database test.
vi.mock("@tedix/db/queries/billing/inference-reads", () => ({
	startInferenceReads: () => ({}),
}));
vi.mock("./provider-model-pricing", () => ({
	resolveProviderModelRate: mocks.rate,
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: mocks.policy,
	listResidencyProviders: mocks.pool,
	recordResidencyExecution: mocks.receipt,
}));
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: mocks.decrypt,
}));
import { resetResidencyPolicyCache } from "./data-residency";
vi.mock("./runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("@tedix/db/queries/provider-executions", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/provider-executions")>()),
	findProviderExecutionAdmission: async () => mocks.persisted,
	buildProviderExecutionInsertStatement: async (
		_db: unknown,
		row: Record<string, unknown>,
	) => {
		mocks.persisted = row;
	},
}));
import { kernelGatewayFetch } from "../rpc/routers/kernel/llm";
const env = {
	DB: {} as D1Database,
	TEDIX_BILLING_SETTLEMENT_MODE: "external",
	AI_GATEWAY_ACCOUNT_ID: "example-account",
	AI_GATEWAY_LLM_ID: "example-gateway",
	CF_AI_GATEWAY_TOKEN: "fictional-gateway-token",
	SECRETS_MASTER_KEY: "fictional-master",
};
const execution = {
	provider: "azure-openai" as const,
	requestModel: "text-model",
	providerResource: "lark-eu",
	providerOrigin: "https://lark-eu.openai.azure.com",
	deployment: "text-model",
	apiKind: "azure-responses" as const,
	transportKind: "gateway-https" as const,
	gatewayAccountId: "example-account",
	gatewayId: "example-gateway",
};
const member = {
	memberKey: "regional-text",
	modalities: ["text" as const, "image" as const],
	revision: 1,
	jurisdiction: "eu" as const,
	enabled: true,
	credentialRef: "REGIONAL_MODEL_KEY",
	evidenceRef: "https://evidence.example/regional-processing",
	expiresAt: "2099-01-01T00:00:00.000Z",
	execution,
};
function send(requestInput = false) {
	const url = "https://lark-eu.openai.azure.com/openai/v1/responses";
	const init = {
		method: "POST",
		body: JSON.stringify({ model: "text-model", input: "fictional prompt" }),
		headers: { "api-key": "sdk-placeholder" },
	};
	const fetcher = kernelGatewayFetch(env, { organizationId: "org_lark" })!;
	return requestInput ? fetcher(new Request(url, init)) : fetcher(url, init);
}
beforeEach(() => {
	vi.resetAllMocks();
	resetResidencyPolicyCache();
	mocks.persisted = null;
	mocks.policy.mockResolvedValue({ mode: "eu", revision: 1 });
	mocks.pool.mockResolvedValue([member]);
	mocks.secret.mockResolvedValue({ encryptedValue: "fictional-encrypted" });
	mocks.decrypt.mockResolvedValue("fictional-regional-key");
	mocks.budget.mockResolvedValue({
		allowed: true,
		settlementMode: "external",
		reservationId: null,
		expiresAt: null,
		estimatedCredits: null,
	});
	mocks.sent.mockResolvedValue(new Response("{}"));
	mocks.rate.mockResolvedValue({ status: "unpriced", reason: "missing_rate" });
	vi.stubGlobal("fetch", mocks.sent);
});
afterEach(() => vi.unstubAllGlobals());
describe("AI Gateway custom cost on the kernel Azure transport", () => {
	it("prices the send at the governed rate of the admitted regional identity", async () => {
		mocks.rate.mockResolvedValue({
			status: "resolved",
			rate: {
				id: "rate-lark",
				inputMicrousdPerMillion: 2_000_000,
				outputMicrousdPerMillion: 8_000_000,
				cacheReadMicrousdPerMillion: 500_000,
				cacheWriteMicrousdPerMillion: 2_000_000,
			},
		});
		await send();
		expect(mocks.rate).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				provider: execution.provider,
				modelId: execution.requestModel,
				deploymentScope: providerDeploymentScope(execution),
			}),
		);
		const [, init] = mocks.sent.mock.calls[0]!;
		expect(JSON.parse(init.headers.get("cf-aig-custom-cost"))).toEqual({
			per_token_in: 0.000002,
			per_token_out: 0.000008,
			per_cache_read_token: 0.0000005,
			per_cache_write_token: 0,
		});
	});
});
describe("EU restriction at the actual kernel provider transport", () => {
	it.each([false, true])(
		"rejects redirects (Request input: %s)",
		async (requestInput) => {
			mocks.sent.mockResolvedValueOnce(
				new Response(null, {
					status: 307,
					headers: { location: "https://elsewhere.example/model" },
				}),
			);
			await expect(send(requestInput)).rejects.toMatchObject({
				code: "BAD_GATEWAY",
			});
			expect(mocks.sent).toHaveBeenCalledOnce();
			const [input, init] = mocks.sent.mock.calls[0]!;
			expect(new Request(input, init).redirect).toBe("manual");
		},
	);

	it("sends only the exact EU endpoint and tenant key; keeps credentials out of persisted evidence", async () => {
		await send();
		expect(mocks.sent).toHaveBeenCalledOnce();
		const [url, init] = mocks.sent.mock.calls[0]!;
		expect(url).toBe(
			"https://gateway.ai.cloudflare.com/v1/example-account/example-gateway/azure-openai/lark-eu/openai/v1/responses",
		);
		expect(init.headers.get("api-key")).toBe("fictional-regional-key");
		expect(init.headers.get("cf-aig-collect-log")).toBe("false");
		expect(JSON.stringify(mocks.persisted)).not.toContain(
			"fictional-regional-key",
		);
		expect(JSON.stringify(mocks.receipt.mock.calls)).not.toContain(
			"fictional-regional-key",
		);
		expect(mocks.receipt.mock.calls[0]![1]).toMatchObject({
			policyRevision: 1,
			credentialRef: "REGIONAL_MODEL_KEY",
			poolRevision: 1,
		});
	});
	it.each(["pool", "credential"])(
		"blocks a missing %s before transport and budget",
		async (kind) => {
			if (kind === "pool") mocks.pool.mockResolvedValue([]);
			else mocks.secret.mockResolvedValue(undefined);
			await expect(send()).rejects.toThrow(/EU_PROVIDER_/);
			expect(mocks.sent).not.toHaveBeenCalled();
			expect(mocks.budget).not.toHaveBeenCalled();
		},
	);
	it("blocks transport and budget after policy read retries are exhausted", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			mocks.policy.mockRejectedValue(Error("unavailable"));
			const rejected = expect(send()).rejects.toThrow(
				/RESIDENCY_POLICY_UNAVAILABLE/,
			);
			await vi.runAllTimersAsync();
			await rejected;
			expect(mocks.sent).not.toHaveBeenCalled();
			expect(mocks.budget).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
	it("revalidates a queued request before returning dispatch authority", async () => {
		mocks.policy
			.mockResolvedValueOnce({ mode: "eu", revision: 1 })
			.mockResolvedValue({ mode: "eu", revision: 2 });
		await expect(send()).rejects.toThrow(/RESIDENCY_POLICY_UNAVAILABLE/);
		expect(mocks.sent).not.toHaveBeenCalled();
	});
});
