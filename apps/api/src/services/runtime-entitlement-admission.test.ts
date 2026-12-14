import * as coreStoreScope from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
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
	capability: vi.fn(),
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
vi.mock("@tedix/db/queries/control-plane/capability", () => ({
	resolveCapability: mocks.capability,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "org-key",
}));
vi.mock("./runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("./provider-model-pricing", () => ({
	resolveProviderModelRate: mocks.rate,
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
afterEach(() => vi.restoreAllMocks());
describe("provider execution admission", () => {
	it("checks residency on the selected Postgres store when no D1 binding exists", async () => {
		const selected = {} as DbClient;
		vi.spyOn(coreStoreScope, "coreDb").mockReturnValue(selected);
		await expect(
			authorizeRuntimeInference({
				plane: "organization_kernel",
				db: {} as DbClient,
				env: {
					CORE_STORE: "postgres",
					TEDIX_BILLING_SETTLEMENT_MODE: "external",
				},
				request: request("external"),
				nowMs: now,
			}),
		).resolves.toMatchObject({ allowed: true });
		expect(authorizeDataResidency).toHaveBeenCalledWith(
			expect.objectContaining({ db: selected }),
		);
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
	it("rejects a residency change during budget admission", async () => {
		vi.mocked(authorizeDataResidency)
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ policy: { revision: 2 } } as never);
		const result = await authorizeRuntimeInference({
			plane: "organization_kernel",
			db: {} as never,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
			request: request("external"),
			nowMs: now,
		});
		expect(result).toMatchObject({
			allowed: false,
			code: "residency_policy_unavailable",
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
	it("matching retry retains its ID and deadline; expired retry fails", async () => {
		const input = {
			plane: "organization_kernel" as const,
			db: {} as never,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
			request: request("external"),
			nowMs: now,
		};
		const first = await authorizeRuntimeInference(input);
		expect(
			await authorizeRuntimeInference({ ...input, nowMs: now + 1000 }),
		).toEqual(first);
		await expect(
			authorizeRuntimeInference({ ...input, nowMs: now + 600000 }),
		).rejects.toThrow(/expired/);
	});
	it("records the organization model-route revision a tenant call runs on", async () => {
		mocks.capability.mockResolvedValue({
			capability: "model-route",
			owner: "organization",
			revisionId: "route-rev-1",
			version: 1,
			publishedAt: null,
			definition: {
				modelRoutes: {
					version: 1,
					routes: [
						{
							id: "litellm",
							api: "openai-chat",
							baseUrl: "https://gateway.example.com/v1",
							auth: {
								kind: "bearer",
								header: "authorization",
								credentialRef: "ORG_LLM_KEY",
							},
							models: { "azure/chat": "litellm-chat" },
						},
					],
					defaultRouteId: "litellm",
					backup: [],
					platformFallback: false,
				},
			},
		});
		const admitted = await authorizeRuntimeInference({
			plane: "organization_kernel" as const,
			db: {} as never,
			env: {
				TEDIX_BILLING_SETTLEMENT_MODE: "external",
				SECRETS_MASTER_KEY: "secret",
			},
			request: {
				...request("external"),
				execution: {
					provider: "tenant" as const,
					requestModel: "azure/chat",
					gatewayAccountId: null,
					gatewayId: null,
					transportKind: "direct-https" as const,
					apiKind: "tenant-chat" as const,
					providerResource: null,
					providerOrigin: "https://gateway.example.com",
					deployment: "litellm-chat",
				},
				metadata: { modelRouteRevisionId: "route-rev-1" },
			},
			nowMs: now,
		});
		expect(mocks.capability).toHaveBeenCalledWith(
			expect.anything(),
			"org",
			"model-route",
			"route-rev-1",
		);
		expect(admitted).toMatchObject({
			allowed: true,
			tenantPaid: true,
			modelRouteRevisionId: "route-rev-1",
		});
		expect(mocks.insert).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ modelRouteRevisionId: "route-rev-1" }),
			undefined,
		);
	});
	describe("an EU-only organization's tenant routes", () => {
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
		const euMember = (execution: ReturnType<typeof tenantRoute>) => ({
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
		const admit = (
			execution: ReturnType<typeof tenantRoute>,
			metadata: Record<string, unknown> = {},
		) =>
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
					execution,
					metadata: { residencyModality: "text", ...metadata },
				},
				nowMs: now,
			});
		beforeEach(() => {
			mocks.residencyPolicy.mockResolvedValue({ mode: "eu", revision: 3 });
			mocks.capability.mockResolvedValue({
				capability: "model-route",
				owner: "organization",
				revisionId: "route-rev-1",
				version: 1,
				publishedAt: null,
				definition: {
					modelRoutes: {
						version: 1,
						routes: ["eu", "us"].map((id) => ({
							id,
							api: "openai-chat",
							baseUrl: `https://${id}.gateway.example.com/v1`,
							auth: {
								kind: "bearer",
								header: "authorization",
								credentialRef: "ORG_LLM_KEY",
							},
							models: { "azure/chat": "litellm-chat" },
						})),
						defaultRouteId: "eu",
						backup: [{ routeId: "us" }],
						platformFallback: false,
					},
				},
			});
		});
		it("admits a verified EU model route and refuses its non-EU backup hop", async () => {
			const eu = tenantRoute("https://eu.gateway.example.com");
			mocks.residencyPool.mockResolvedValue([euMember(eu)]);
			await expect(
				admit(eu, { modelRouteRevisionId: "route-rev-1" }),
			).resolves.toMatchObject({
				allowed: true,
				tenantPaid: true,
				sendBefore: expect.any(String),
			});
			expect(mocks.residencyReceipt).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					memberKey: "acme-eu",
					policyRevision: 3,
					providerOrigin: "https://eu.gateway.example.com",
				}),
			);
			// The fallback hop is admitted as its own call: no retry crosses residency.
			mocks.insert.mockClear();
			await expect(
				admit(tenantRoute("https://us.gateway.example.com"), {
					modelRouteRevisionId: "route-rev-1",
				}),
			).resolves.toMatchObject({
				allowed: false,
				code: "eu_provider_route_required",
			});
			// So is an image on the text-only EU entry.
			await expect(
				admit(eu, {
					modelRouteRevisionId: "route-rev-1",
					residencyModality: "image",
				}),
			).resolves.toMatchObject({
				allowed: false,
				code: "eu_provider_route_required",
			});
			expect(mocks.insert).not.toHaveBeenCalled();
			expect(mocks.budget).toHaveBeenCalledTimes(1);
		});
		it("refuses the organization's gateway at an unverified endpoint", async () => {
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
			mocks.residencyPool.mockResolvedValue([
				euMember({ ...gateway, providerOrigin: "https://llm.eu.example.com" }),
			]);
			await expect(admit(gateway)).resolves.toMatchObject({
				allowed: false,
				code: "eu_provider_route_required",
			});
			mocks.residencyPool.mockResolvedValue([euMember(gateway)]);
			await expect(admit(gateway)).resolves.toMatchObject({
				allowed: true,
				providerKeyId: "gateway/acme",
			});
		});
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

describe("Tedix-account-only retrieval calls", () => {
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

	it("ignores the flag outside the in-API kernel", async () => {
		mocks.providerKey.mockResolvedValueOnce(ownKey);
		const decision = await authorizeRuntimeInference({
			plane: "workspace_object",
			db: {} as DbClient,
			env: {
				TEDIX_BILLING_SETTLEMENT_MODE: "external",
				SECRETS_MASTER_KEY: "secret",
			},
			request: searchRequest,
			nowMs: now,
		});
		expect(mocks.providerKey).toHaveBeenCalledOnce();
		expect(decision).toMatchObject({
			allowed: true,
			providerKeyId: "workers-ai-own",
		});
	});
});

describe("server-owned inference caller plane", () => {
	it("does not infer kernel authority from a remote request source", async () => {
		await expect(
			authorizeRuntimeInference({
				db: {} as never,
				env: {
					TEDIX_BILLING_SETTLEMENT_MODE: "external",
					SECRETS_MASTER_KEY: "secret",
				},
				plane: "remote_runtime",
				request: { ...request("external"), originToken: "invalid" },
				nowMs: now,
			}),
		).rejects.toThrow(/signature/);
		expect(mocks.find).not.toHaveBeenCalled();
		expect(mocks.budget).not.toHaveBeenCalled();
	});
	it("rejects absent server authority even when source is kernel", async () => {
		await expect(
			authorizeRuntimeInference({
				db: {} as never,
				env: { TEDIX_BILLING_SETTLEMENT_MODE: "external" },
				request: request("external"),
			} as never),
		).rejects.toThrow(/server-owned/);
		expect(mocks.find).not.toHaveBeenCalled();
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

describe("workspace-object admission read failures", () => {
	it("fails closed when the replay read throws", async () => {
		const error = new Error("database unavailable");
		mocks.find.mockRejectedValue(error);
		await expect(
			authorizeRuntimeInference({
				plane: "workspace_object",
				db: {} as never,
				env: { TEDIX_BILLING_SETTLEMENT_MODE: "managed" },
				request: request("managed"),
			}),
		).rejects.toBe(error);
		expect(mocks.find).toHaveBeenCalledTimes(1);
		expect(mocks.budget).not.toHaveBeenCalled();
		expect(mocks.insert).not.toHaveBeenCalled();
	});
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
} from "@tedix/api-contract/schemas/billing";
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
