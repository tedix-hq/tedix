import { RPCHandler } from "@orpc/server/fetch";
import * as coreStoreScope from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import {
	azureDirectExecutionIdentity,
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
	providerDeploymentScope,
	vendorKeyExecutionIdentity,
	type ProviderExecutionIdentity,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { sumProviderKeySpend } from "@tedix/db/queries/billing/provider-key-spend";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { mapRowToCallCost } from "../jobs/gateway-provider-call-cost";
import { matchesGatewayExecution } from "../jobs/gateway-execution-match";
import type { BaseContext } from "../rpc/orpc";
import { runtimeEntitlementsContractRouter } from "../rpc/routers/runtime-entitlements";
import * as encryption from "@tedix/db/utils/secrets-encryption";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { selectChatModelForTurn } from "../../../tedi-runtime/src/turn-model-selection";
import { privateInferenceOriginGuard } from "../../../tedi-runtime/src/runtime-inference-origin";
import { generateText, streamText } from "ai";
import { recordGatewayUsage } from "./gateway-usage";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	budget: vi.fn(),
	find: vi.fn(),
	insert: vi.fn(),
	rate: vi.fn(),
	priceUsage: vi.fn(),
	providers: vi.fn(),
	residencyPolicy: vi.fn(),
	residencyPool: vi.fn(),
	residencyReceipt: vi.fn(),
	gateway: vi.fn(),
	providerKey: vi.fn(),
	actualProviderKey: undefined as unknown as (...args: never[]) => unknown,
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: mocks.residencyPolicy,
	listResidencyProviders: mocks.residencyPool,
	recordResidencyExecution: mocks.residencyReceipt,
}));
vi.mock("./provider-key-admission", async (original) => {
	const actual = await original<typeof import("./provider-key-admission")>();
	mocks.actualProviderKey = actual.admitProviderKey;
	return {
		...actual,
		admitGatewayProvider: mocks.gateway,
		admitProviderKey: (...args: Parameters<typeof actual.admitProviderKey>) =>
			mocks.providerKey(...args),
	};
});
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => ({
		providers: await mocks.providers(),
	}),
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "fixture-org-key",
}));
vi.mock("./runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("./provider-model-pricing", () => ({
	resolveProviderModelRate: mocks.rate,
	priceProviderUsage: mocks.priceUsage,
	createProviderUsagePricer: () => async () => ({
		costUsd: 0.01,
		rateVersionId: "fixture-rate",
		reason: null,
	}),
}));
vi.mock("@tedix/db/queries/provider-executions", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/provider-executions")>()),
	findProviderExecutionAdmission: mocks.find,
	buildProviderExecutionInsertStatement: mocks.insert,
}));
// Only the actual budget admission the native fixture runs reads these two.
vi.mock("@tedix/db/queries/model-catalog", async () => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	return {
		getModelCatalogConfig: async () =>
			modelCatalogConfig([
				modelCatalogEntry("azure-openai/custom"),
				modelCatalogEntry("aws-bedrock/anthropic.claude-opus-5-5"),
				modelCatalogEntry("cloudflare/auto"),
			]),
	};
});
vi.mock("@tedix/db/queries/billing/reservations", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/billing/reservations")
	>()),
	estimateAiCredits: async () => 1,
	prepareAiCreditEstimate: async () => () => 1,
}));
vi.mock("./data-residency", async (original) => ({
	...(await original<typeof import("./data-residency")>()),
	authorizeDataResidency: vi.fn().mockResolvedValue(null),
}));
import { authorizeRuntimeInference } from "./runtime-entitlement-admission";
import { authorizeDataResidency } from "./data-residency";
import { recordProviderKeyUsage } from "./provider-key-usage";
const now = Date.parse("2026-09-20T07:00:00.000Z");
const execution = {
	provider: "azure-openai" as const,
	requestModel: "custom",
	gatewayAccountId: "account",
	gatewayId: "gateway",
	transportKind: "gateway-https" as const,
	apiKind: "azure-responses" as const,
	providerResource: "resource",
	providerOrigin: "https://resource.openai.azure.com",
	deployment: "custom",
};
function request(mode: "managed" | "external" | "disabled") {
	return {
		organizationId: "org",
		settlementMode: mode,
		source: "kernel" as const,
		execution,
		workItemId: null,
		estimatedInputTokens: 10,
		estimatedOutputTokens: 20,
		idempotencyKey: "attempt-key",
	};
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.providerKey.mockReset().mockImplementation(mocks.actualProviderKey);
	mocks.residencyPolicy.mockResolvedValue(null);
	mocks.residencyPool.mockResolvedValue([]);
	mocks.rate.mockResolvedValue({ status: "unpriced", reason: "missing_rate" });
	mocks.providers.mockResolvedValue(platformRunnerPolicy.providers);
	mocks.find.mockResolvedValue(null);
	mocks.budget.mockImplementation(async (input) => {
		if (input.execution) mocks.find.mockResolvedValue(input.execution);
		return {
			allowed: true,
			settlementMode: input.request.settlementMode,
			reservationId: input.execution?.billingReservationId ?? null,
			expiresAt: null,
			estimatedCredits: null,
		};
	});
	mocks.insert.mockImplementation((_db, input) => {
		mocks.find.mockResolvedValue(input);
		return Promise.resolve();
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
describe("provider execution admission", () => {
	it("checks residency on the selected store and again during budget admission", async () => {
		const selected = {} as DbClient;
		const cases = [
			{
				name: "a residency change during budget admission",
				env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
				residency: [null, { policy: { revision: 2 } }],
				expected: { allowed: false, code: "residency_policy_unavailable" },
			},
			{
				name: "the selected Postgres store when no D1 binding exists",
				env: {
					CORE_STORE: "postgres",
					TEDIX_BILLING_SETTLEMENT_MODE: "external",
				},
				store: selected,
				expected: { allowed: true },
			},
		];
		for (const row of cases) {
			// Each row needs a fresh admission, not the previous row's replay.
			mocks.find.mockResolvedValue(null);
			mocks.insert.mockClear();
			for (const decision of row.residency ?? []) {
				vi.mocked(authorizeDataResidency).mockResolvedValueOnce(
					decision as never,
				);
			}
			if (row.store) {
				vi.spyOn(coreStoreScope, "coreDb").mockReturnValue(row.store);
			}
			await expect(
				authorizeRuntimeInference({
					plane: "organization_kernel",
					db: {} as DbClient,
					env: row.env,
					request: request("external"),
					nowMs: now,
				}),
				row.name,
			).resolves.toMatchObject(row.expected);
			if (row.store) {
				expect(authorizeDataResidency, row.name).toHaveBeenCalledWith(
					expect.objectContaining({ db: row.store }),
				);
				expect(mocks.insert, row.name).toHaveBeenCalledOnce();
			}
		}
	});
	it("returns the governed Azure rate for the admitted identity and input band", async () => {
		mocks.rate.mockResolvedValueOnce({
			status: "resolved",
			rate: {
				id: "rate-short",
				inputMicrousdPerMillion: 1_250_000,
				outputMicrousdPerMillion: 10_000_000,
				cacheReadMicrousdPerMillion: 125_000,
				cacheWriteMicrousdPerMillion: 1_250_000,
			},
		});
		const result = await authorizeRuntimeInference({
			plane: "organization_kernel",
			db: {} as never,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
			request: request("external"),
			nowMs: now,
		});
		expect(mocks.rate).toHaveBeenCalledWith(expect.anything(), {
			provider: "azure-openai",
			modelId: "custom",
			deploymentScope: providerDeploymentScope(execution),
			occurredAt: new Date(now).toISOString(),
			inputTokens: 10,
		});
		expect(result).toMatchObject({
			allowed: true,
			providerRate: {
				rateVersionId: "rate-short",
				inputMicrousdPerMillion: 1_250_000,
				outputMicrousdPerMillion: 10_000_000,
				cacheReadMicrousdPerMillion: 125_000,
				cacheWriteMicrousdPerMillion: 1_250_000,
			},
		});
	});
	it("admits Azure directly on the organization's own key without any platform Azure or gateway settings", async () => {
		const placeholder = azureDirectExecutionIdentity(
			"custom",
			"azure-responses",
		);
		const admit = () =>
			authorizeRuntimeInference({
				plane: "organization_kernel",
				db: {} as never,
				env: {
					TEDIX_BILLING_SETTLEMENT_MODE: "managed",
					SECRETS_MASTER_KEY: "master",
				},
				request: {
					...request("managed"),
					execution: placeholder,
					idempotencyKey: crypto.randomUUID(),
					metadata: { residencyModality: "text" },
				},
				nowMs: now,
			});
		// No Azure key: Tedix pays nothing and has no resource to send to.
		await expect(admit()).resolves.toMatchObject({
			allowed: false,
			code: "provider_key_unavailable",
		});
		expect(mocks.budget).not.toHaveBeenCalled();
		mocks.providers.mockResolvedValue({
			...platformRunnerPolicy.providers,
			"key/azure-openai": {
				name: "Azure OpenAI (your key)",
				kind: "api_key",
				enabled: true,
				billing: "Your own key",
				apiKey: {
					vendor: "azure-openai",
					endpoint: "https://org-resource.openai.azure.com",
					secretRef: "PROVIDER_AZURE_OPENAI_KEY",
				},
				chatProviders: ["azure-openai"],
				efforts: [],
				models: {},
			},
		});
		const result = await admit();
		expect(result).toMatchObject({
			allowed: true,
			tenantPaid: true,
			providerKeyId: "key/azure-openai",
			providerApiKey: "fixture-org-key",
			providerExecution: {
				providerResource: "org-resource",
				providerOrigin: "https://org-resource.openai.azure.com",
				deployment: "custom",
				gatewayAccountId: null,
				gatewayId: null,
				transportKind: "direct-https",
			},
		});
		// Residency uses the Providers destination, not the placeholder or a platform pool key.
		mocks.residencyPolicy.mockResolvedValue({ mode: "eu", revision: 1 });
		const member = {
			memberKey: "verified-azure",
			revision: 1,
			modalities: ["text"],
			jurisdiction: "eu",
			credentialRef: "PROVIDER_AZURE_OPENAI_KEY",
			evidenceRef: "https://evidence.example/eu",
			expiresAt: "2026-12-01T00:00:00.000Z",
			enabled: true,
		};
		mocks.residencyPool.mockResolvedValue([
			{
				...member,
				execution: azureDirectExecutionIdentity(
					"custom",
					"azure-responses",
					"different-resource",
				),
			},
		]);
		await expect(admit()).resolves.toMatchObject({
			allowed: false,
			code: "eu_provider_route_required",
		});
		mocks.residencyPool.mockResolvedValue([
			{
				...member,
				execution: azureDirectExecutionIdentity(
					"custom",
					"azure-responses",
					"org-resource",
				),
			},
		]);
		mocks.find.mockResolvedValue(null);
		await expect(admit()).resolves.toMatchObject({
			allowed: true,
			tenantPaid: true,
		});
		expect(mocks.residencyReceipt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				providerOrigin: "https://org-resource.openai.azure.com",
			}),
		);
		// The organization pays: no credit hold, settled outside the wallet.
		expect(mocks.budget).toHaveBeenCalledWith(
			expect.objectContaining({ tenantPaid: true, execution: undefined }),
		);
		expect(mocks.insert).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				settlementMode: "external",
				billingReservationId: null,
				providerKeyId: "key/azure-openai",
				providerResource: "org-resource",
			}),
			undefined,
		);
	});
	it("runs Workers AI on the organization's own key without Tedix's Cloudflare account", async () => {
		const placeholder = {
			...execution,
			provider: "workers-ai" as const,
			requestModel: "@cf/fixture/model",
			gatewayAccountId: WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
			gatewayId: null,
			transportKind: "workers-ai-binding" as const,
			apiKind: "workers-ai-chat" as const,
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		};
		const admit = () =>
			authorizeRuntimeInference({
				plane: "organization_kernel",
				db: {} as never,
				env: {
					TEDIX_BILLING_SETTLEMENT_MODE: "managed",
					SECRETS_MASTER_KEY: "master",
				},
				request: { ...request("managed"), execution: placeholder },
				nowMs: now,
			});
		mocks.providerKey.mockResolvedValueOnce({ kind: "none" });
		await expect(admit()).resolves.toMatchObject({
			allowed: false,
			code: "provider_key_unavailable",
		});
		expect(mocks.budget).not.toHaveBeenCalled();
		mocks.providerKey.mockResolvedValueOnce({
			kind: "key",
			providerKeyId: "key/workers-ai",
			apiKey: "fixture-tenant-token",
			identity: workersAiKeyExecutionIdentity({
				account: "tenantaccount1",
				model: "@cf/fixture/model",
			}),
		});
		await expect(admit()).resolves.toMatchObject({
			allowed: true,
			tenantPaid: true,
			providerKeyId: "key/workers-ai",
			providerExecution: { providerResource: "tenantaccount1" },
		});
	});
	it("does not grant admission when the managed batch produced no receipt", async () => {
		mocks.budget.mockResolvedValue({
			allowed: true,
			settlementMode: "managed",
			reservationId: "reservation",
			expiresAt: null,
			estimatedCredits: 0,
		});
		await expect(
			authorizeRuntimeInference({
				plane: "organization_kernel" as const,
				db: {} as never,
				env: { TEDIX_BILLING_SETTLEMENT_MODE: "managed" },
				request: request("managed"),
				nowMs: now,
			}),
		).rejects.toThrow(/not persisted/);
	});
	it("denial never inserts an execution", async () => {
		mocks.budget.mockResolvedValue({
			allowed: false,
			code: "payment_required",
			entitlement: null,
		});
		expect(
			await authorizeRuntimeInference({
				plane: "organization_kernel" as const,
				db: {} as never,
				env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
				request: request("external"),
				nowMs: now,
			}),
		).toMatchObject({ allowed: false });
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("recovers from a replay read failure without changing the original ID or deadline", async () => {
		const input = {
			plane: "organization_kernel" as const,
			db: {} as never,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
			request: request("external"),
			nowMs: now,
		};
		const first = await authorizeRuntimeInference(input);
		mocks.find.mockRejectedValueOnce(new Error("database unavailable"));
		expect(
			await authorizeRuntimeInference({ ...input, nowMs: now + 1000 }),
		).toEqual(first);
		expect(mocks.insert).toHaveBeenCalledOnce();
		await expect(
			authorizeRuntimeInference({ ...input, nowMs: now + 600000 }),
		).rejects.toThrow(/expired/);
	});
	it("refuses an organization endpoint outside a verified Providers gateway", async () => {
		const tenantRoute = (origin: string, deployment = "litellm-chat") => ({
			provider: "tenant" as const,
			requestModel: "azure/chat",
			gatewayAccountId: null,
			gatewayId: null,
			transportKind: "direct-https" as const,
			apiKind: "tenant-chat" as const,
			providerResource: null,
			providerOrigin: origin,
			deployment,
		});
		const euMember = (execution: ProviderExecutionIdentity) => ({
			memberKey: "acme-eu",
			revision: 1,
			execution,
			modalities: ["text" as const],
			jurisdiction: "eu" as const,
			credentialRef: "ORG_LLM_KEY",
			evidenceRef: "https://evidence.example/acme-eu",
			expiresAt: "2026-12-01T00:00:00.000Z",
			enabled: true,
		});
		const gateway = {
			...tenantRoute("https://llm.example.com", "openai/gpt-6-mini"),
			requestModel: "gateway/acme/openai/gpt-6-mini",
		};
		mocks.gateway.mockResolvedValue({
			kind: "key",
			providerKeyId: "gateway/acme",
			apiKey: "gateway-key",
			identity: gateway,
		});
		const vendor = vendorKeyExecutionIdentity({
			provider: "anthropic",
			model: "fixture",
		});
		mocks.providerKey.mockResolvedValue({
			kind: "key",
			providerKeyId: "key/anthropic",
			apiKey: "fixture-key",
			identity: vendor,
		});
		const euOnly = { mode: "eu", revision: 3 };
		const cases = [
			{
				// A model-route capability hop names the org's endpoint directly; it
				// would skip the gateway's base URL pin, monthly limit and fallback rules.
				name: "a model-route hop to an endpoint that is not a gateway",
				residency: null,
				pool: [],
				execution: tenantRoute("https://gateway.example.com"),
				metadata: { modelRouteRevisionId: "route-rev-1" },
				expected: { allowed: false, code: "model_route_unavailable" },
				untouched: [mocks.gateway, mocks.budget, mocks.insert],
			},
			{
				name: "an EU-only gateway at an unverified endpoint",
				residency: euOnly,
				pool: [
					euMember({
						...gateway,
						providerOrigin: "https://llm.eu.example.com",
					}),
				],
				execution: gateway,
				metadata: { residencyModality: "text" },
				expected: { allowed: false, code: "eu_provider_route_required" },
			},
			{
				name: "a selected direct vendor key at a different endpoint from the EU catalog",
				residency: euOnly,
				pool: [
					euMember({ ...vendor, providerOrigin: "https://llm.eu.example.com" }),
				],
				execution: vendor,
				metadata: { residencyModality: "text" },
				expected: { allowed: false, code: "eu_provider_route_required" },
			},
			{
				name: "an EU-only gateway at its verified endpoint",
				residency: euOnly,
				pool: [euMember(gateway)],
				execution: gateway,
				metadata: { residencyModality: "text" },
				expected: { allowed: true, providerKeyId: "gateway/acme" },
			},
		];
		for (const row of cases) {
			mocks.residencyPolicy.mockResolvedValue(row.residency);
			mocks.residencyPool.mockResolvedValue(row.pool);
			await expect(
				authorizeRuntimeInference({
					plane: "organization_kernel" as const,
					db: {} as never,
					env: {
						TEDIX_BILLING_SETTLEMENT_MODE: "external",
						SECRETS_MASTER_KEY: "secret",
					},
					request: {
						...request("external"),
						idempotencyKey: crypto.randomUUID(),
						execution: row.execution,
						metadata: row.metadata,
					},
					nowMs: now,
				}),
				row.name,
			).resolves.toMatchObject(row.expected);
			for (const mock of row.untouched ?? []) {
				expect(mock, row.name).not.toHaveBeenCalled();
			}
		}
	});
	it("rejects cross-account replay of the admission key", async () => {
		const input = {
			plane: "organization_kernel" as const,
			db: {} as never,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
			request: request("external"),
			nowMs: now,
		};
		await authorizeRuntimeInference(input);
		await expect(
			authorizeRuntimeInference({
				...input,
				request: {
					...input.request,
					execution: { ...execution, gatewayAccountId: "foreign" },
				},
			}),
		).rejects.toThrow(/identity conflict/);
	});
});

describe("kernel authority and Tedix-account-only calls", () => {
	const searchRequest = {
		...request("external"),
		source: "system" as const,
		execution: {
			provider: "workers-ai" as const,
			requestModel: "@cf/qwen/qwen3-vl-embedding-2b",
			gatewayAccountId: "tedix-account",
			gatewayId: null,
			transportKind: "workers-ai-binding" as const,
			apiKind: "workers-ai-chat" as const,
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		},
		metadata: { source: "content_index", tedixAccountOnly: true },
	};
	const ownKey = {
		kind: "key" as const,
		providerKeyId: "workers-ai-own",
		apiKey: "own-cloudflare-token",
		identity: {
			...searchRequest.execution,
			gatewayAccountId: null,
			transportKind: "direct-https" as const,
			providerResource: "fictionalaccount",
			providerOrigin: "https://api.cloudflare.com",
		},
	};

	it("keeps a kernel AI Search call on Tedix's account, off the organization's key", async () => {
		mocks.providerKey.mockResolvedValueOnce(ownKey);
		const decision = await authorizeRuntimeInference({
			plane: "organization_kernel",
			db: {} as DbClient,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
			request: searchRequest,
			nowMs: now,
		});
		expect(decision).toMatchObject({ allowed: true });
		expect(decision).not.toHaveProperty("providerKeyId");
		expect(mocks.providerKey).not.toHaveBeenCalled();
		expect(mocks.budget.mock.calls[0]![0].tenantPaid).toBe(false);
	});

	it("grants kernel authority only to the server-owned in-API kernel plane", async () => {
		mocks.providerKey.mockResolvedValue(ownKey);
		const env = {
			TEDIX_BILLING_SETTLEMENT_MODE: "external",
			SECRETS_MASTER_KEY: "secret",
		};
		const cases = [
			{
				name: "a remote request source claiming the kernel",
				input: {
					plane: "remote_runtime",
					env,
					request: { ...request("external"), originToken: "invalid" },
					nowMs: now,
				},
				rejects: /signature/,
				untouched: [mocks.find, mocks.budget],
			},
			{
				name: "a kernel source with no server-owned plane",
				input: {
					env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
					request: request("external"),
				},
				rejects: /server-owned/,
				untouched: [mocks.find],
			},
			{
				name: "the Tedix-account-only flag outside the in-API kernel",
				input: {
					plane: "workspace_object",
					env,
					request: searchRequest,
					nowMs: now,
				},
				resolves: { allowed: true, providerKeyId: "workers-ai-own" },
				calledOnce: [mocks.providerKey],
			},
		];
		for (const row of cases) {
			for (const mock of [mocks.find, mocks.budget, mocks.providerKey]) {
				mock.mockClear();
			}
			const decision = authorizeRuntimeInference({
				db: {} as DbClient,
				...row.input,
			} as never);
			if (row.rejects) {
				await expect(decision, row.name).rejects.toThrow(row.rejects);
			} else {
				await expect(decision, row.name).resolves.toMatchObject(row.resolves);
			}
			for (const mock of row.untouched ?? []) {
				expect(mock, row.name).not.toHaveBeenCalled();
			}
			for (const mock of row.calledOnce ?? []) {
				expect(mock, row.name).toHaveBeenCalledOnce();
			}
		}
	});
});

import { DatabaseSync } from "node:sqlite";
import { is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { createDbClient } from "@tedix/db/client";
import * as tables from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	signRuntimeInferenceOrigin,
	verifyRuntimeInferenceOrigin,
} from "@tedix/auth/runtime-inference-origin";
import type {
	WalletHoldInput,
	WalletHoldResult,
} from "@tedix/api-contract/schemas/billing-wallet";
/**
 * The organization wallet Durable Object, as the API reaches it over
 * `MCP_SERVICE`: holds dedupe by idempotency key and release deletes them.
 */
function fakeWallet() {
	const holds = new Map<string, WalletHoldInput>();
	const released: string[] = [];
	const wallet = {
		holds,
		released,
		/** Runs inside the hold call, before admission writes its fence. */
		onHold: undefined as (() => void) | undefined,
		live: () => holds.size,
		wallet: vi.fn(
			async (_org: string, route: string, body: unknown): Promise<unknown> => {
				if (route === "release") {
					const { holdId } = body as { holdId: string };
					released.push(holdId);
					for (const [key, hold] of holds)
						if (hold.holdId === holdId) holds.delete(key);
					return { released: true };
				}
				const input = body as WalletHoldInput;
				const known = holds.get(input.idempotencyKey);
				if (!known) {
					holds.set(input.idempotencyKey, input);
					wallet.onHold?.();
				}
				const hold = known ?? input;
				return {
					allowed: true,
					holdId: hold.holdId,
					credits: hold.credits,
					expiresAt: hold.expiresAt,
					replayed: Boolean(known),
				} satisfies WalletHoldResult;
			},
		),
	};
	return wallet;
}
const zeroOrigin = () => ({
	kind: "unselected_native" as const,
	root: {
		owner: { orgId: "org", tediId: "tedi", objectId: "a".repeat(64) },
		objectName: "root",
		className: "AgentTediDO" as const,
		path: [],
		generation: 0 as const,
	},
	selected: {
		owner: { orgId: "org", tediId: "tedi", objectId: "a".repeat(64) },
		className: "AgentTediDO" as const,
		identityName: "root",
		facetName: null,
		path: [],
		generation: 0 as const,
	},
	configurationHash: "b".repeat(64),
});
async function nativeFixture(mode: "managed" | "external" | "disabled") {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			...Object.values(tables).filter((value): value is SQLiteTable =>
				is(value, SQLiteTable),
			),
		),
	);
	sqlite
		.prepare(
			"INSERT INTO organizations(id,name,slug) VALUES ('org','org','org')",
		)
		.run();
	sqlite
		.prepare(
			"INSERT INTO tedis(id,organization_id,name,slug,isolate_agent_id) VALUES ('tedi','org','tedi','tedi','root')",
		)
		.run();
	sqlite.exec(
		"INSERT INTO billing_plan_versions(id,plan_key,version,status,name,included_monthly_credits,max_tedis,max_cron_jobs_per_tedi,max_iterations_per_task,effective_at,created_at) VALUES ('plan','growth',1,'active','Plan',15000,10,10,10,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'); INSERT INTO billing_accounts(organization_id,plan_version_id,status,billing_mode,period_start,period_end,created_at,updated_at) VALUES ('org','plan','active','internal','2026-01-01T00:00:00Z','2100-01-01T00:00:00Z','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
	);
	const db = createDbClient(createD1Facade(sqlite));
	const owner = await vi.importActual<
		typeof import("@tedix/db/queries/provider-executions")
	>("@tedix/db/queries/provider-executions");
	mocks.find.mockImplementation(owner.findProviderExecutionAdmission);
	mocks.insert.mockImplementation(owner.buildProviderExecutionInsertStatement);
	const wallet = fakeWallet();
	const { authorizeRuntimeBudget } = await vi.importActual<
		typeof import("./runtime-budget-admission")
	>("./runtime-budget-admission");
	mocks.budget.mockImplementation(async (input) =>
		mode === "managed"
			? authorizeRuntimeBudget(input)
			: {
					allowed: true,
					settlementMode: mode,
					reservationId: null,
					expiresAt: null,
					estimatedCredits: null,
				},
	);
	const projection = { ...request(mode), tediId: "tedi" };
	const token = await signRuntimeInferenceOrigin({
		secret: "secret",
		request: projection,
		origin: zeroOrigin(),
	});
	return {
		sqlite,
		db,
		owner,
		wallet,
		input: {
			db,
			env: {
				TEDIX_BILLING_SETTLEMENT_MODE: mode,
				SECRETS_MASTER_KEY: "secret",
				MCP_SERVICE: wallet,
			},
			plane: "remote_runtime" as const,
			request: { ...projection, originToken: token },
		},
	};
}
describe("native admission owning D1 guard", () => {
	it("runs a direct OpenAI runtime turn and reports usage for the admitted execution", async () => {
		const f = await nativeFixture("managed");
		using sqlite = f.sqlite;
		const modelRef = "openai/fixture";
		const execution = vendorKeyExecutionIdentity({
			provider: "openai",
			model: "fixture",
		});
		mocks.providerKey.mockResolvedValue({
			kind: "key",
			providerKeyId: "key/openai",
			apiKey: "fixture-openai-key",
			identity: execution,
		});
		const record = vi.fn();
		const sent = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (target) => {
				if (String(target) === "https://cloudflare.com/cdn-cgi/trace")
					return new Response("colo=TEST\n");
				return Response.json({
					id: "resp-test",
					object: "response",
					created_at: 1,
					model: "fixture",
					status: "completed",
					output: [
						{
							type: "message",
							id: "msg-test",
							role: "assistant",
							content: [{ type: "output_text", text: "ok", annotations: [] }],
						},
					],
					usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
				});
			});
		const env = {
			SECRETS_MASTER_KEY: "secret",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			API_SERVICE: {
				fetch: async (target: RequestInfo | URL, init?: RequestInit) => {
					const request = new Request(target, init);
					const { json } = await request.json();
					if (request.url.endsWith("/recordGatewayUsage")) {
						record(json);
						return Response.json({ json: { recorded: true } });
					}
					expect(request.url).toMatch(/\/authorizeInference$/);
					return Response.json({
						json: await authorizeRuntimeInference({
							...f.input,
							request: json,
						}),
					});
				},
			} as Fetcher,
		};
		const { model } = selectChatModelForTurn(
			env,
			{ modelRef },
			{ orgId: "org", tediId: "tedi" },
			undefined,
			undefined,
			privateInferenceOriginGuard(zeroOrigin(), () => {}),
			undefined,
			undefined,
			modelCatalogConfig([modelCatalogEntry(modelRef)]),
		);
		expect(
			(await generateText({ model, prompt: "Fixture", maxRetries: 0 })).text,
		).toBe("ok");
		const vendorRequests = sent.mock.calls
			.map(([target]) => target)
			.filter(
				(target) => String(target) !== "https://cloudflare.com/cdn-cgi/trace",
			);
		expect(vendorRequests).toHaveLength(1);
		const outbound = vendorRequests[0] as Request;
		expect(outbound.url).toBe("https://api.openai.com/v1/responses");
		expect(outbound.headers.get("authorization")).toBe(
			"Bearer fixture-openai-key",
		);
		expect(outbound.headers.has("cf-aig-authorization")).toBe(false);
		const persisted = sqlite
			.prepare(
				"SELECT id, provider_key_id, settlement_mode FROM provider_execution_attempts",
			)
			.get();
		expect(persisted).toMatchObject({
			provider_key_id: "key/openai",
			settlement_mode: "external",
		});
		expect(record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				executionId: persisted?.id,
				usage: expect.objectContaining({ inputTokens: 5, outputTokens: 1 }),
			}),
		);
	});

	it("charges reported Azure usage to the exact Providers key and refuses it at its monthly limit", async () => {
		const f = await nativeFixture("managed");
		using sqlite = f.sqlite;
		const providerId = "key/azure-openai";
		const providers = {
			...platformRunnerPolicy.providers,
			[providerId]: {
				name: "Tenant Azure",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				apiKey: {
					vendor: "azure-openai",
					endpoint: "https://org-resource.openai.azure.com",
					secretRef: "AZURE_KEY",
				},
				chatProviders: ["azure-openai"],
				efforts: [],
				models: {},
				monthlySpendLimitUsd: 0.01,
			},
		};
		mocks.providers.mockResolvedValue(providers);
		const execution = azureDirectExecutionIdentity("custom", "azure-responses");
		const admit = () =>
			authorizeRuntimeInference({
				...f.input,
				plane: "organization_kernel",
				request: {
					...request("managed"),
					execution,
					idempotencyKey: crypto.randomUUID(),
				},
			});
		await expect(admit()).resolves.toMatchObject({
			allowed: false,
			code: "provider_key_unavailable",
		});
		mocks.rate.mockResolvedValue({
			status: "resolved",
			rate: {
				id: "fixture-rate",
				inputMicrousdPerMillion: 1,
				outputMicrousdPerMillion: 1,
				cacheReadMicrousdPerMillion: 0,
				cacheWriteMicrousdPerMillion: 0,
			},
		});
		const decision = await admit();
		expect(decision).toMatchObject({
			allowed: true,
			tenantPaid: true,
			providerKeyId: providerId,
		});
		if (!decision.allowed) throw new Error("Expected tenant Azure admission");
		await expect(
			recordProviderKeyUsage({
				db: f.db,
				env: {},
				request: {
					organizationId: "org",
					executionId: decision.executionId,
					inputTokens: 7,
					outputTokens: 3,
				},
			}),
		).resolves.toEqual({ recorded: true });
		await expect(admit()).resolves.toMatchObject({
			allowed: false,
			code: "provider_spend_limit_reached",
		});
		expect(f.wallet.live()).toBe(0);
	});

	it.each(["gateway", "direct"] as const)(
		"runs a %s Bedrock turn on its Providers key without platform AWS settings",
		exerciseBedrockTurn,
	);
	async function exerciseBedrockTurn(transport: "gateway" | "direct") {
		const direct = transport === "direct";
		const f = await nativeFixture("managed");
		using sqlite = f.sqlite;
		const providerId = "key/aws-bedrock";
		const modelRef = "aws-bedrock/anthropic.claude-opus-5-5";
		const providers = {
			[providerId]: {
				name: "Test Bedrock",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				apiKey: {
					vendor: "aws-bedrock",
					accountId: "222222222222",
					region: "eu-west-1",
					secretRef: "TEST_KEY",
				},
				chatProviders: ["aws-bedrock"],
				efforts: [],
				models: {},
			},
		};
		mocks.providers.mockResolvedValue(providers);
		vi.spyOn(encryption, "decryptSecret").mockResolvedValue(
			"TESTKEYID0000000001:secretsecretsecretsecret",
		);
		const platformAccount = vi.fn((): string | undefined => undefined);
		const platformRegion = vi.fn((): string | undefined => undefined);
		const apiEnv = {
			...f.input.env,
			get AWS_BEDROCK_ACCOUNT_ID() {
				return platformAccount();
			},
			get AWS_BEDROCK_REGION() {
				return platformRegion();
			},
		};
		const message = {
			id: "msg",
			type: "message",
			role: "assistant",
			model: "anthropic.claude-opus-5-5",
			content: [{ type: "text", text: "ok" }],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 5, output_tokens: 1 },
		};
		const frames = [
			{
				type: "message_start",
				message: {
					...message,
					content: [],
					stop_reason: null,
					usage: {
						input_tokens: 5,
						output_tokens: 0,
						cache_read_input_tokens: 3,
						cache_creation_input_tokens: 2,
					},
				},
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "ok" },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		const sent = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
			direct
				? new Response(
						frames
							.map(
								(frame) =>
									`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
							)
							.join(""),
						{ headers: { "content-type": "text/event-stream" } },
					)
				: Response.json(message),
		);
		if (direct) {
			vi.stubGlobal("fetch", sent);
			mocks.priceUsage.mockResolvedValue({
				costUsd: 0.001,
				rateVersionId: "fixture-rate",
				reason: null,
			});
		}
		const env = {
			AZURE_CHAT_DEPLOYMENT: "default",
			AZURE_OPENAI_API_VERSION: "test",
			...(direct
				? {}
				: {
						AI_GATEWAY_ACCOUNT_ID: "gateway-account",
						AI_GATEWAY_LLM_ID: "llm",
						AI_GATEWAY_BINDING_PROVIDERS: "aws-bedrock",
						AI: { fetch: sent } as unknown as Ai,
					}),
			SECRETS_MASTER_KEY: "secret",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			// The runtime snapshots its environment. Leave the platform bindings
			// absent here and spy on credential lookups only in the admission API.
			API_SERVICE: {
				fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
					const request = new Request(url, init);
					const { json } = await request.json();
					if (request.url.endsWith("/recordGatewayUsage"))
						return Response.json({
							json: await recordGatewayUsage(
								{ DB: createD1Facade(sqlite) },
								json,
							),
						});
					expect(request.url).toMatch(/\/authorizeInference$/);
					const decision = await authorizeRuntimeInference({
						...f.input,
						env: apiEnv,
						request: json,
					});
					return Response.json({ json: decision });
				},
			} as Fetcher,
		};
		const { model } = selectChatModelForTurn(
			env,
			{ modelRef },
			{ orgId: "org", tediId: "tedi" },
			undefined,
			undefined,
			privateInferenceOriginGuard(zeroOrigin(), () => {}),
			undefined,
			undefined,
			modelCatalogConfig([modelCatalogEntry(modelRef)]),
		);
		const invoke = () =>
			generateText({ model, prompt: "Fixture", maxRetries: 0 });
		expect(
			await (direct
				? streamText({ model, prompt: "Fixture", maxRetries: 0 }).text
				: invoke().then((result) => result.text)),
		).toBe("ok");
		expect(platformAccount).not.toHaveBeenCalled();
		expect(platformRegion).not.toHaveBeenCalled();
		expect(sent).toHaveBeenCalledOnce();
		const [url, init] = sent.mock.calls[0]!;
		if (direct)
			expect(String(url)).toBe(
				"https://bedrock-mantle.eu-west-1.api.aws/anthropic/v1/messages",
			);
		else
			expect(String(url)).toMatch(
				/\/bedrock-mantle\/eu-west-1\/anthropic\/v1\/messages$/,
			);
		expect(new Headers(init?.headers).get("authorization")).toMatch(
			/Credential=TESTKEYID0000000001\/\d+\/eu-west-1\/bedrock-mantle\//,
		);
		const metadata = JSON.parse(
			new Headers(init?.headers).get("cf-aig-metadata") ?? "null",
		);
		const executionId = direct
			? (sqlite
					.prepare("SELECT provider_execution_id FROM tedi_call_costs")
					.get()?.provider_execution_id as string)
			: decodeAiGatewayAttribution(metadata.attribution)!.executionId!;
		const [execution] = await f.owner.getProviderExecutionsByIds(f.db, [
			executionId,
		]);
		expect(execution).toMatchObject({
			providerKeyId: providerId,
			providerResource: "222222222222",
			settlementMode: "external",
			billingReservationId: null,
		});
		if (direct) {
			expect(metadata).toBeNull();
			expect(execution).toMatchObject({
				transportKind: "direct-https",
				gatewayId: null,
				gatewayAccountId: null,
			});
			expect(
				sqlite
					.prepare(
						"SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM tedi_call_costs",
					)
					.get(),
			).toEqual({
				input_tokens: 10,
				output_tokens: 1,
				cache_read_tokens: 3,
				cache_write_tokens: 2,
			});
		} else {
			// Gateway ingestion joins the outbound attribution to the admitted row.
			const log = {
				id: "bedrock-log",
				created_at: new Date().toISOString(),
				metadata,
				provider: "aws-bedrock",
				model: modelRef,
				path: String(url).split("/aws-bedrock/")[1]!,
				success: true,
				cached: false,
				tokens_in: 5,
				tokens_out: 1,
			};
			expect(
				matchesGatewayExecution(log, "llm", "gateway-account", execution!),
			).toBe(true);
			await insertCallCosts(f.db, [
				mapRowToCallCost(log, "llm", {
					execution: execution!,
					costUsd: 0.001,
					rateVersionId: "fixture-rate",
					reason: null,
				}),
			]);
		}
		expect(
			await sumProviderKeySpend(f.db, {
				organizationId: "org",
				provider: "aws-bedrock",
				providerResource: "222222222222",
				since: execution!.authorizedAt,
				keyInstance: {
					id: providerId,
					historical: false,
					includeBedrockMeter: false,
				},
			}),
		).toEqual({ calls: 1, costUsd: 0.001 });
		if (direct) {
			mocks.providers.mockResolvedValue({
				[providerId]: {
					...providers[providerId],
					monthlySpendLimitUsd: 0.001,
				},
			});
			await expect(invoke()).rejects.toThrow(/spend limit/i);
			mocks.providers.mockResolvedValue(providers);
			mocks.residencyPolicy.mockResolvedValue({ mode: "eu", revision: 1 });
			await expect(invoke()).rejects.toThrow(/requires EU model processing/);
			mocks.residencyPolicy.mockResolvedValue(null);
			mocks.providers.mockResolvedValue(platformRunnerPolicy.providers);
			platformAccount.mockReturnValue("111111111111");
			platformRegion.mockReturnValue("us-west-2");
			await expect(invoke()).rejects.toThrow(
				/needs your organization's own Amazon Bedrock key/,
			);
			expect(sent).toHaveBeenCalledTimes(1);
			return;
		}
		mocks.providers.mockResolvedValue(platformRunnerPolicy.providers);
		await expect(invoke()).rejects.toThrow(
			/Platform Bedrock needs a configured AWS account and region/,
		);
		expect(sent).toHaveBeenCalledTimes(1);
		platformAccount.mockReturnValue("111111111111");
		platformRegion.mockReturnValue("us-west-2");
		expect((await invoke()).text).toBe("ok");
		const [platformUrl, platformInit] = sent.mock.calls[1]!;
		expect(String(platformUrl)).toMatch(
			/\/bedrock-mantle\/us-west-2\/anthropic\/v1\/messages$/,
		);
		expect(new Headers(platformInit?.headers).has("authorization")).toBe(false);
		expect(
			sqlite
				.prepare(
					"SELECT provider_resource, billing_reservation_id FROM provider_execution_attempts WHERE settlement_mode='managed'",
				)
				.get(),
		).toEqual({
			provider_resource: "111111111111",
			billing_reservation_id: expect.any(String),
		});
	}
	it.each(["managed"] as const)(
		"keeps immutable %s receipt and denies changed canonical custody",
		async (mode) => {
			const f = await nativeFixture(mode);
			const first = await authorizeRuntimeInference(f.input);
			const stored = f.sqlite
				.prepare("SELECT * FROM provider_execution_attempts")
				.get();
			expect(await authorizeRuntimeInference(f.input)).toEqual(first);
			expect(
				f.sqlite.prepare("SELECT * FROM provider_execution_attempts").get(),
			).toEqual(stored);
			f.sqlite.exec("UPDATE tedis SET isolate_agent_id='changed'");
			await expect(authorizeRuntimeInference(f.input)).rejects.toThrow(
				/policy/,
			);
			expect(
				f.sqlite.prepare("SELECT * FROM provider_execution_attempts").get(),
			).toEqual(stored);
		},
	);
	it("releases the managed wallet hold if custody changes before the fence insert", async () => {
		const f = await nativeFixture("managed");
		f.wallet.onHold = () =>
			f.sqlite.exec("UPDATE tedis SET isolate_agent_id='changed'");
		await expect(authorizeRuntimeInference(f.input)).rejects.toThrow(
			/refused by its dispatch guard/,
		);
		expect(
			f.sqlite
				.prepare("SELECT count(*) n FROM provider_execution_attempts")
				.get(),
		).toEqual({ n: 0 });
		expect(f.wallet.live()).toBe(0);
		expect(f.wallet.released).toHaveLength(1);
	});
});

describe("runtime inference replay read failures over RPC", () => {
	it.each(["rejects", "stalls"])(
		"returns 503 within 3 s when the replay read %s twice",
		async (failure) => {
			const { input, wallet } = await nativeFixture("managed");
			if (failure === "rejects")
				mocks.find.mockRejectedValue(new Error("private database detail"));
			else mocks.find.mockImplementation(() => new Promise(() => {}));
			const handler = new RPCHandler(runtimeEntitlementsContractRouter);
			const rpc = new Request("https://api.tedix.test/authorizeInference", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({ json: input.request }),
			});
			const startedAt = performance.now();
			const result = await handler.handle(rpc, {
				context: {
					db: input.db,
					env: input.env,
					headers: rpc.headers,
				} as BaseContext,
			});
			expect(performance.now() - startedAt).toBeLessThan(3_000);
			expect(result.response?.status).toBe(503);
			expect(await result.response?.json()).toMatchObject({
				json: {
					defined: true,
					code: "SERVICE_UNAVAILABLE",
					message:
						"Inference admission replay read unavailable; retry shortly.",
				},
			});
			expect(mocks.find).toHaveBeenCalledTimes(2);
			expect(mocks.budget).not.toHaveBeenCalled();
			expect(mocks.insert).not.toHaveBeenCalled();
			expect(wallet.live()).toBe(0);
		},
	);
});

it("managed retry replays its wallet hold, stays linked and cannot promote legacy provenance", async () => {
	const f = await nativeFixture("managed");
	const first = await authorizeRuntimeInference(f.input);
	expect(await authorizeRuntimeInference(f.input)).toEqual(first);
	expect(f.wallet.live()).toBe(1);
	expect(f.wallet.released).toEqual([]);
	f.sqlite.exec(
		"UPDATE provider_execution_attempts SET origin=NULL,origin_hash=NULL",
	);
	await expect(authorizeRuntimeInference(f.input)).rejects.toThrow(
		/provenance/,
	);
	expect(
		f.sqlite.prepare("SELECT origin FROM provider_execution_attempts").get(),
	).toEqual({ origin: null });
});

it.each(["managed"] as const)(
	"positive native generation in %s cannot claim gen0 or bypass a finite permit",
	async (mode) => {
		const f = await nativeFixture(mode);
		const zero = zeroOrigin();
		const owner = zero.root.owner;
		const accepted = {
			owner,
			runId: "run",
			sessionKey: "session",
			principalId: "human",
			inputHash: "e".repeat(64),
			requestHash: "f".repeat(64),
			generation: 1,
		};
		const origin = {
			kind: "accepted_native",
			root: { ...zero.root, generation: 1, accepted },
			selected: { ...zero.selected, generation: 1, accepted },
			operation: null,
			configurationHash: null,
		};
		const projection = { ...request(mode), tediId: "tedi", runId: "run" };
		const token = await signRuntimeInferenceOrigin({
			secret: "secret",
			request: projection,
			origin,
		});
		await expect(
			authorizeRuntimeInference({
				...f.input,
				request: { ...projection, originToken: token },
			}),
		).rejects.toThrow();
		expect(
			f.sqlite
				.prepare("SELECT count(*) n FROM provider_execution_attempts")
				.get(),
		).toEqual({ n: 0 });
		expect(f.wallet.live()).toBe(0);
	},
);

import {
	FiniteExecutionAuthorizationSchema,
	HistoricalExposureSchema,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import {
	historicalRequestHash,
	historicalExposureSet,
	recordHistoricalExposure,
	recordFiniteExecutionAuthorization,
} from "@tedix/db/queries/billing/historical-exposure";
async function finiteFixture(mode: "managed" | "external" | "disabled") {
	const f = await nativeFixture(mode);
	const org = "00000000-0000-4000-8000-000000000001",
		tedi = "00000000-0000-4000-8000-000000000002",
		user = "00000000-0000-4000-8000-000000000003",
		plan = "00000000-0000-4000-8000-000000000004";
	f.sqlite.prepare("UPDATE organizations SET id=?").run(org);
	f.sqlite
		.prepare("UPDATE tedis SET id=?,organization_id=?,isolate_agent_id='old'")
		.run(tedi, org);
	f.sqlite.prepare("UPDATE billing_plan_versions SET id=?").run(plan);
	f.sqlite
		.prepare("UPDATE billing_accounts SET organization_id=?,plan_version_id=?")
		.run(org, plan);
	await f.db.insert(tables.organizationMembers).values({
		id: "member",
		organizationId: org,
		userId: user,
		descopeUserId: "human",
		email: "human@example.test",
		role: "owner",
		status: "active",
	});
	const observedAt = new Date().toISOString();
	const inspection = {
		tediId: tedi,
		operationId: "exposure",
		rootObjectId: "c".repeat(64),
		objectId: "c".repeat(64),
		targetPath: [],
		expectedGeneration: 1,
		snapshotId: "d".repeat(64),
		sourceHash: "e".repeat(64),
	};
	const exposure = HistoricalExposureSchema.parse({
		id: crypto.randomUUID(),
		organizationId: org,
		tediId: tedi,
		rootObjectName: "old",
		rootObjectId: inspection.rootObjectId,
		targetPath: [],
		objectName: "old",
		objectId: inspection.objectId,
		className: "AgentTediDO",
		generation: 1,
		snapshotId: inspection.snapshotId,
		sourceHash: inspection.sourceHash,
		manifestHash: null,
		originalRunId: null,
		originalWorkId: null,
		originalPeriod: null,
		usage: null,
		costMicros: null,
		effects: "UNKNOWN",
		exposure: "UNKNOWN",
		workflowCount: 0,
		fiberCount: 0,
		identityCount: 1,
		observedBy: "human",
		observedUserId: user,
		observedAt,
		requestHash: await historicalRequestHash([org, "human", user, inspection]),
	});
	await recordHistoricalExposure(f.db, {
		operationId: "exposure",
		payload: exposure,
	});
	f.sqlite.exec("UPDATE tedis SET isolate_agent_id='root'");
	const set = await historicalExposureSet(f.db, org, tedi);
	const input = {
		kind: "authorize_fresh_execution",
		tediId: tedi,
		operationId: "permit",
		expectedRevision: 0,
		exposureSetHash: set.hash,
		freshRootName: "root",
		freshRootId: "a".repeat(64),
		preparedGeneration: 1,
		executionGeneration: 2,
		leafScopes: [],
		funding: {
			accountId: org,
			entitlementVersion: 1,
			settlementMode: mode,
			billingMode: "internal",
			status: "active",
			planVersionId: plan,
			planVersion: 1,
			periodStart: "2026-01-01T00:00:00Z",
			periodEnd: "2100-01-01T00:00:00Z",
			stripeEnvironment: null,
		},
		maxSendDurationSeconds: 30,
		expiresAt: new Date(Date.now() + 60000).toISOString(),
		acknowledgeUnboundedUnknownExposure: true,
		acknowledgeOutstandingSendWindowAfterRevocation: true,
	};
	const grant = FiniteExecutionAuthorizationSchema.parse({
		id: crypto.randomUUID(),
		organizationId: org,
		tediId: tedi,
		revision: 1,
		kind: "decision",
		decisionId: null,
		recordedBy: "human",
		recordedUserId: user,
		recordedAt: observedAt,
		requestHash: await historicalRequestHash([org, "human", user, input]),
		input,
		authority: "finite_execution_permit",
		preparation: {
			state: "held",
			generation: 1,
			inspectionHash: "f".repeat(64),
			receiver: "raw-cutover-v1",
		},
		exposures: [exposure],
		exposureOperations: [{ id: exposure.id, operationId: "exposure" }],
	});
	expect(await recordFiniteExecutionAuthorization(f.db, grant)).not.toBeNull();
	const zero = zeroOrigin(),
		owner = { orgId: org, tediId: tedi, objectId: "a".repeat(64) };
	const accepted = {
		owner,
		runId: "run",
		sessionKey: "session",
		principalId: "human",
		inputHash: "e".repeat(64),
		requestHash: "f".repeat(64),
		generation: 2,
	};
	const origin = {
		kind: "accepted_native",
		root: { ...zero.root, owner, generation: 2, accepted },
		selected: { ...zero.selected, owner, generation: 2, accepted },
		operation: null,
		configurationHash: null,
	};
	const projection = {
		...request(mode),
		organizationId: org,
		tediId: tedi,
		runId: "run",
	};
	const originToken = await signRuntimeInferenceOrigin({
		secret: "secret",
		request: projection,
		origin,
	});
	return {
		...f,
		grant,
		input: { ...f.input, request: { ...projection, originToken } },
	};
}
it.each(["managed"] as const)(
	"uses current finite permit and immutable bounded %s window",
	async (mode) => {
		const f = await finiteFixture(mode);
		const start = Date.now();
		const first = await authorizeRuntimeInference(f.input);
		expect(first.allowed).toBe(true);
		if (!first.allowed) throw new Error("Denied finite fixture");
		expect(Date.parse(first.sendBefore) - start).toBeLessThanOrEqual(31000);
		expect(await authorizeRuntimeInference(f.input)).toEqual(first);
		expect(
			f.sqlite.prepare("SELECT policy FROM provider_execution_attempts").get()
				?.policy,
		).toContain(f.grant.id);
		f.sqlite.exec("UPDATE organization_members SET status='inactive'");
		await expect(authorizeRuntimeInference(f.input)).rejects.toThrow(/policy/);
	},
);
it.each(["member", "funding", "set", "revocation"] as const)(
	"denies finite %s race after preparation without any hold or receipt",
	async (change) => {
		const f = await finiteFixture("managed");
		f.wallet.onHold = () => {
			if (change === "member")
				f.sqlite.exec("UPDATE organization_members SET status='inactive'");
			if (change === "funding")
				f.sqlite.exec("UPDATE billing_accounts SET status='suspended'");
			if (change === "set")
				f.sqlite.exec(
					"UPDATE billing_historical_exposures SET request_hash='changed'",
				);
			if (change === "revocation")
				f.sqlite.exec(
					"UPDATE billing_historical_decisions SET kind='revocation'",
				);
		};
		await expect(authorizeRuntimeInference(f.input)).rejects.toThrow();
		expect(
			f.sqlite
				.prepare("SELECT count(*) n FROM provider_execution_attempts")
				.get(),
		).toEqual({ n: 0 });
		expect(f.wallet.live()).toBe(0);
	},
);
it("does not select an older valid permit beneath a malformed latest decision", async () => {
	const f = await finiteFixture("external");
	f.sqlite
		.prepare(
			"INSERT INTO billing_historical_decisions(id,organization_id,tedi_id,revision,kind,decision_id,operation_id,request_hash,payload,recorded_by,recorded_user_id,recorded_at) VALUES (?,?,?,2,'decision',NULL,'latest',?,'{}','human',?,?)",
		)
		.run(
			crypto.randomUUID(),
			f.grant.organizationId,
			f.grant.tediId,
			"a".repeat(64),
			f.grant.recordedUserId,
			new Date().toISOString(),
		);
	await expect(authorizeRuntimeInference(f.input)).rejects.toThrow(
		/not persisted/,
	);
	expect(
		f.sqlite
			.prepare("SELECT count(*) n FROM provider_execution_attempts")
			.get(),
	).toEqual({ n: 0 });
});

describe("deployment-owned kernel Auto routing", () => {
	const routing = {
		version: 1 as const,
		modality: "text" as const,
		mode: "restricted" as const,
		allowedProviders: ["workers-ai"],
		allowedModels: null,
	};
	const auto = {
		...execution,
		provider: "workers-ai" as const,
		requestModel: "cloudflare/auto",
		apiKind: "workers-ai-chat" as const,
		providerResource: null,
		providerOrigin: null,
		deployment: null,
		autoRouting: routing,
	};
	it("refuses missing or mismatched routing before database or budget effects", async () => {
		for (const routed of [
			undefined,
			{ ...routing, allowedProviders: ["azure-openai"] },
			{ ...routing, allowedProviders: null, mode: "unrestricted" as const },
		]) {
			await expect(
				authorizeRuntimeInference({
					plane: "organization_kernel",
					db: {} as never,
					env: {
						TEDIX_BILLING_SETTLEMENT_MODE: "external",
						AI_GATEWAY_AUTO_ALLOWED_PROVIDERS: "workers-ai",
					},
					request: {
						...request("external"),
						execution: { ...auto, autoRouting: routed },
					},
					nowMs: now,
				}),
			).rejects.toThrow();
		}
		expect(mocks.find).not.toHaveBeenCalled();
		expect(mocks.budget).not.toHaveBeenCalled();
	});
});

it("captures finite authorization before real crypto awaits and preserves Auto finite enforcement", async () => {
	const f = await finiteFixture("external");
	const { originToken, ...projection } = f.input.request;
	const origin = await verifyRuntimeInferenceOrigin({
		secret: "secret",
		request: projection,
		token: originToken,
	});
	const routing = {
		version: 1 as const,
		modality: "text" as const,
		mode: "unrestricted" as const,
		allowedProviders: null,
		allowedModels: null,
	};
	const identity = {
		...projection.execution,
		provider: "workers-ai" as const,
		requestModel: "cloudflare/auto",
		apiKind: "workers-ai-chat" as const,
		providerResource: null,
		providerOrigin: null,
		deployment: null,
		autoRouting: routing,
	};
	const at = new Date().toISOString();
	const candidate = {
		...identity,
		id: crypto.randomUUID(),
		organizationId: projection.organizationId,
		tediId: projection.tediId,
		source: projection.source,
		runId: projection.runId,
		workItemId: projection.workItemId,
		idempotencyKey: projection.idempotencyKey,
		settlementMode: "external" as const,
		billingReservationId: null,
		deploymentScope: providerDeploymentScope(identity),
		authorizedAt: at,
		sendBefore: new Date(Date.parse(at) + 1000).toISOString(),
	};
	try {
		const originalId = f.grant.id;
		const pending = f.owner.prepareProviderExecutionAdmission(
			f.db,
			candidate,
			origin,
			f.grant,
		);
		f.grant.id = "00000000-0000-4000-8000-000000000099";
		f.grant.input.expiresAt = "2000-01-01T00:00:00.000Z";
		const prepared = await pending;
		expect(prepared.execution.policy).toMatchObject({
			kind: "auto_router_v1",
			finite: { authorizationId: originalId },
			routing,
		});
		await f.owner.buildProviderExecutionInsertStatement(
			f.db,
			prepared.execution,
			prepared.guard,
		);
		expect(
			await f.owner.findProviderExecutionAdmission(
				f.db,
				candidate.organizationId,
				candidate.idempotencyKey,
				prepared.guard,
			),
		).not.toBeNull();
		f.sqlite.exec("UPDATE organization_members SET status='inactive'");
		expect(
			await f.owner.findProviderExecutionAdmission(
				f.db,
				candidate.organizationId,
				candidate.idempotencyKey,
				prepared.guard,
			),
		).toBeNull();
	} finally {
		f.sqlite.close();
	}
});
