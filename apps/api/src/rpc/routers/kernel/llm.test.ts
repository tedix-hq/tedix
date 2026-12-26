import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	bedrockExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import * as publishedCatalog from "@tedix/db/queries/model-catalog";
import { createOrgSecret } from "@tedix/db/queries/organization-secrets";
import { buildProviderExecutionInsertStatement } from "@tedix/db/queries/provider-executions";
import * as inferenceReads from "@tedix/db/queries/billing/inference-reads";
import * as runnerPolicy from "@tedix/db/queries/runner-policy";
import * as runtimeBudget from "../../../services/runtime-budget-admission";
import * as gatewayUsage from "../../../services/gateway-usage";
import * as inferenceAdmission from "../../../services/runtime-entitlement-admission";
import * as providerKeyUsage from "../../../services/provider-key-usage";
import { runDecisionCardCopyModel } from "../../../services/decision-card-copy-model";
import { authorizeWorkspaceInference } from "../../../services/workspace-inference-admission";
import { apiInferenceAdmission } from "../../../../../workspace-do/src/admission";
import { createGatewayModel } from "../../../../../workspace-do/src/model-completions";
import type {
	AuthorizeWorkspaceInferenceInput,
	RecordGatewayUsageInput,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { encryptSecret } from "@tedix/db/utils/secrets-encryption";
import { generateText, type LanguageModel, streamText } from "ai";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { kernelGatewayMetadata } from "./gateway-attribution";
import { organizationKeyVendors } from "../../../services/model-catalog-providers";
import {
	azureGatewayByokHeaders,
	configuredKernelModel,
	type KernelEnv,
	kernelModel as selectKernelModel,
} from "./llm";

const catalog = modelCatalogConfig(
	[
		"cloudflare/auto",
		"azure-openai/gpt-6.1-sol",
		"azure-openai/gpt-6.1-terra",
		"azure-openai/gpt-6-luna",
		"azure-openai/gpt-5.6-luna",
		"workers-ai/@cf/meta/llama-3.1-8b-instruct-fast",
		"local-openai/test-org/test-model",
		"anthropic/claude-sonnet-5-5",
	].map((ref) => modelCatalogEntry(ref)),
);
const kernelModel = (...args: Parameters<typeof selectKernelModel>) =>
	selectKernelModel(args[0], args[1], args[2], catalog);
const AZURE_ENV = {
	AZURE_OPENAI_RESOURCE: "tedix-resource",
	AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	CF_AI_GATEWAY_TOKEN: "token",
} as unknown as KernelEnv;

describe("kernelModel provider selection", () => {
	it("selects the configured local model only in the local installation", () => {
		const env = {
			ENVIRONMENT: "development",
			TEDIX_LOCAL_DEMO_ENABLED: "true",
			TEDIX_LOCAL_INFERENCE_BACKEND: "local",
			TEDIX_LOCAL_MODEL_BASE_URL: "http://127.0.0.1:1234/v1",
			TEDIX_LOCAL_MODEL_IDS: "test-org/test-model",
			KERNEL_MODEL_REF: "local-openai/test-org/test-model",
		} satisfies KernelEnv;
		const selected = kernelModel(env);
		expect(selected?.modelRef).toBe(env.KERNEL_MODEL_REF);
		expect(selected?.pricingIdentity).toMatchObject({
			provider: "local-openai",
			transportKind: "loopback",
			providerOrigin: "http://127.0.0.1:1234",
			requestModel: "test-org/test-model",
			gatewayAccountId: null,
		});
		expect(kernelModel({ ...env, ENVIRONMENT: "production" })).toBeNull();
		expect(
			kernelModel({ ...env, TEDIX_LOCAL_MODEL_IDS: "other-model" }),
		).toBeNull();
	});

	it("selects exact deployed v6 refs with Responses pricing identity", () => {
		for (const deployment of ["gpt-6.1-sol", "gpt-6-luna"]) {
			const selected = kernelModel(AZURE_ENV, {
				modelRef: `azure-openai/${deployment}`,
			});
			expect(selected?.pricingIdentity).toMatchObject({
				requestModel: deployment,
				deployment,
				apiKind: "azure-responses",
			});
			expect(
				typeof selected?.model === "object" && selected.model.modelId,
			).toBe(deployment);
		}
	});

	it("selects an Azure deployment for the organization's own key without Tedix's Azure resource", () => {
		const {
			AZURE_OPENAI_RESOURCE: _resource,
			AZURE_CHAT_DEPLOYMENT: _deployment,
			...gatewayOnly
		} = AZURE_ENV;
		const override = { modelRef: "azure-openai/gpt-6.1-sol" };
		expect(kernelModel(gatewayOnly, override)).toBeNull();
		const selected = kernelModel(gatewayOnly, override, {
			organizationId: "org-1",
			ownKeyVendors: new Set(["azure-openai"]),
		});
		// Admission swaps in the key's resource, or refuses the call.
		expect(selected?.pricingIdentity).toMatchObject({
			provider: "azure-openai",
			requestModel: "gpt-6.1-sol",
			providerResource: AZURE_ORGANIZATION_KEY_RESOURCE,
		});
		expect(typeof selected?.model === "object" && selected.model.modelId).toBe(
			"gpt-6.1-sol",
		);
	});

	it("selects tenant Azure with only its Providers key configured", () => {
		const override = { modelRef: "azure-openai/gpt-6.1-sol" };
		const ownKeyVendors = organizationKeyVendors({
			"key/azure-openai": {
				name: "Tenant Azure",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				models: {},
				efforts: [],
				apiKey: {
					vendor: "azure-openai",
					endpoint: "https://tenant-resource.openai.azure.com",
					secretRef: "AZURE_KEY",
				},
				chatProviders: ["azure-openai"],
			},
		});
		expect(kernelModel({}, override)).toBeNull();
		expect(
			kernelModel({}, override, { organizationId: "org-1", ownKeyVendors })
				?.modelRef,
		).toBe(override.modelRef);
	});

	it("uses authenticated Gateway BYOK instead of forwarding the Worker Azure key", () => {
		const headers = azureGatewayByokHeaders(
			{
				"api-key": "stale-worker-key",
				"x-test": "kept",
				"cf-aig-no-wholesale": "false",
			},
			"gateway-token",
			"org-1",
		);
		expect(headers.has("api-key")).toBe(false);
		expect(headers.get("cf-aig-no-wholesale")).toBe("true");
		expect(headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
		expect(headers.get("cf-aig-metadata")).toBe(
			JSON.stringify(kernelGatewayMetadata("org-1")),
		);
		expect(headers.get("x-test")).toBe("kept");
	});

	it("allows the tokenless bridge only for the exact loopback local-demo lane", () => {
		const local = {
			AZURE_OPENAI_RESOURCE: "tedix-resource",
			AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
			AI_GATEWAY_ACCOUNT_ID: "account",
			AI_GATEWAY_LLM_ID: "gateway",
			TEDIX_LOCAL_INFERENCE_PROXY_URL: "http://127.0.0.1:8791",
			TEDIX_LOCAL_DEMO_ENABLED: "true",
			DESCOPE_PROJECT_ID: "local-development-disabled",
		} satisfies KernelEnv;
		expect(
			kernelModel(local, { modelRef: "azure-openai/gpt-5.6-luna" }),
		).not.toBeNull();
		expect(
			kernelModel({
				...local,
				TEDIX_LOCAL_INFERENCE_PROXY_URL: "https://evil.test",
			}),
		).toBeNull();
		expect(
			kernelModel({ ...local, DESCOPE_PROJECT_ID: "real-project" }),
		).toBeNull();
		expect(
			kernelModel({ ...local, TEDIX_LOCAL_DEMO_ENABLED: "false" }),
		).toBeNull();
	});

	it("routes governed judgment through the authorized default", () => {
		const selected = kernelModel(AZURE_ENV, undefined, {
			source: "kernel:goal-judge",
		});
		expect(
			typeof selected === "object" &&
				typeof selected?.model === "object" &&
				selected.model.modelId,
		).toBe("gpt-6.1-terra");
	});

	it("routes authority-bearing planning through the authorized default", () => {
		const selected = kernelModel(AZURE_ENV, undefined, {
			source: "kernel:route-plan",
		});
		expect(
			typeof selected === "object" &&
				typeof selected?.model === "object" &&
				selected.model.modelId,
		).toBe("gpt-6.1-terra");
	});
});

it("selects an Anthropic model only when the organization's own key is on", () => {
	const modelRef = "anthropic/claude-sonnet-5-5";
	const off = selectKernelModel(
		AZURE_ENV,
		{ modelRef },
		{ organizationId: "o" },
		catalog,
	);
	expect(off).toBeNull();
	const on = selectKernelModel(
		AZURE_ENV,
		{ modelRef },
		{ organizationId: "o", ownKeyVendors: new Set(["anthropic"]) },
		catalog,
	);
	expect(on?.modelRef).toBe(modelRef);
	expect(on?.pricingIdentity).toMatchObject({
		provider: "anthropic",
		requestModel: "claude-sonnet-5-5",
	});
});

it("runs a fixed Workers AI model on the organization's own key with no Tedix Workers AI route", async () => {
	const modelRef = "workers-ai/@cf/meta/llama-3.1-8b-instruct-fast";
	// No `AI` binding and no Workers AI gateway; only the platform account.
	const core = await migratedCoreFixture();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
		AI_GATEWAY_ACCOUNT_ID: "account",
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
	} as unknown as KernelEnv;
	expect(
		selectKernelModel(env, { modelRef }, { organizationId: "org-1" }, catalog),
	).toBeNull();
	// Auto Router stays Tedix-managed: an own Workers AI key does not run it.
	expect(
		selectKernelModel(
			env,
			{ modelRef: "cloudflare/auto" },
			{ organizationId: "org-1", ownKeyVendors: new Set(["workers-ai"]) },
			catalog,
		),
	).toBeNull();
	const selected = selectKernelModel(
		env,
		{ modelRef },
		{ organizationId: "org-1", ownKeyVendors: new Set(["workers-ai"]) },
		catalog,
	);
	expect(selected?.modelRef).toBe(modelRef);
	const authorize = vi
		.spyOn(inferenceAdmission, "authorizeRuntimeInference")
		.mockResolvedValue({
			allowed: true,
			// The organization's key pays: no credits are held.
			settlementMode: "managed",
			attributionVersion: 3,
			executionId: "12345678-1234-4123-8123-123456789abc",
			sendBefore: "2099-01-01T00:00:00.000Z",
			expiresAt: null,
			estimatedCredits: null,
			reservationId: null,
			tenantPaid: true,
			providerKeyId: "key/workers-ai",
			providerApiKey: "tenant-token",
			providerExecution: {
				provider: "workers-ai",
				requestModel: "@cf/meta/llama-3.1-8b-instruct-fast",
				gatewayAccountId: null,
				gatewayId: null,
				transportKind: "direct-https",
				apiKind: "workers-ai-chat",
				providerResource: "tenantaccount1",
				providerOrigin: "https://api.cloudflare.com",
				deployment: null,
			},
		});
	const recorded = vi
		.spyOn(providerKeyUsage, "recordProviderKeyUsage")
		.mockResolvedValue({ recorded: true } as never);
	const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({
			choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 1 },
		}),
	);
	try {
		const model = selected!.model as Extract<
			LanguageModel,
			{ specificationVersion: "v2" }
		>;
		const result = await withCoreStore(env, async () =>
			model.doGenerate({
				prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		);
		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
		expect(authorize.mock.calls[0]![0].request.execution).toMatchObject({
			provider: "workers-ai",
			transportKind: "workers-ai-binding",
			gatewayAccountId: "account",
		});
		expect(sent).toHaveBeenCalledOnce();
		const [url, init] = sent.mock.calls[0]!;
		expect(String(url)).toBe(
			"https://api.cloudflare.com/client/v4/accounts/tenantaccount1/ai/v1/chat/completions",
		);
		expect(new Headers(init?.headers).get("authorization")).toBe(
			"Bearer tenant-token",
		);
		expect(recorded.mock.calls[0]![0].request).toMatchObject({
			organizationId: "org-1",
			executionId: "12345678-1234-4123-8123-123456789abc",
			inputTokens: 5,
			outputTokens: 1,
		});
	} finally {
		authorize.mockRestore();
		recorded.mockRestore();
		sent.mockRestore();
	}
});

it("sends Bedrock to the organization's own AWS account without Tedix's AI Gateway", async () => {
	const modelRef = "aws-bedrock/us.amazon.nova-micro-v1:0";
	const bedrockCatalog = modelCatalogConfig([modelCatalogEntry(modelRef, {})]);
	const core = await migratedCoreFixture();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
	} as unknown as KernelEnv;
	const context = { organizationId: "org-1" };
	expect(
		selectKernelModel(env, { modelRef }, context, bedrockCatalog),
	).toBeNull();
	const selected = selectKernelModel(
		env,
		{ modelRef },
		{ ...context, ownKeyVendors: new Set(["aws-bedrock"]) },
		bedrockCatalog,
	);
	const executionId = "12345678-1234-4123-8123-123456789abd";
	const authorize = vi
		.spyOn(inferenceAdmission, "authorizeRuntimeInference")
		.mockResolvedValue({
			allowed: true,
			settlementMode: "managed",
			attributionVersion: 3,
			executionId,
			sendBefore: "2099-01-01T00:00:00.000Z",
			expiresAt: null,
			estimatedCredits: null,
			reservationId: null,
			tenantPaid: true,
			providerKeyId: "key/aws-bedrock",
			providerAwsCredentials: {
				accessKeyId: "AKIAFICTIONALKEY0",
				secretAccessKey: "fictional-secret",
			},
			providerExecution: bedrockExecutionIdentity({
				account: "111122223333",
				region: "eu-west-1",
				model: "us.amazon.nova-micro-v1:0",
				transportKind: "direct",
			}),
		});
	const recorded = vi
		.spyOn(gatewayUsage, "recordGatewayUsage")
		.mockResolvedValue({ recorded: true });
	const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({
			output: { message: { role: "assistant", content: [{ text: "ok" }] } },
			stopReason: "end_turn",
			usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
		}),
	);
	try {
		const { text } = await withCoreStore(env, () =>
			generateText({ model: selected!.model, prompt: "hi" }),
		);
		expect(text).toBe("ok");
		const [url, init] = sent.mock.calls[0]!;
		expect(new URL(String(url)).host).toBe(
			"bedrock-runtime.eu-west-1.amazonaws.com",
		);
		expect(new Headers(init?.headers).get("authorization")).toContain(
			"Credential=AKIAFICTIONALKEY0/",
		);
		expect(recorded.mock.calls[0]![1]).toMatchObject({
			organizationId: "org-1",
			executionId,
			success: true,
			usage: { inputTokens: 5, outputTokens: 1 },
		});
	} finally {
		authorize.mockRestore();
		recorded.mockRestore();
		sent.mockRestore();
	}
});

describe("kernel background payer", () => {
	const gatewayRef = "gateway/test/gateway-model";
	const googleRef = "google/gemini-test";
	const organizationId = "test-org";
	const mockBudget = () =>
		vi
			.spyOn(runtimeBudget, "authorizeRuntimeBudget")
			.mockImplementation(
				async ({ db, execution, executionGuard, executionPersisted }) => {
					// Managed admission must persist its dispatch fence before the send.
					if (execution && !executionPersisted)
						await buildProviderExecutionInsertStatement(
							db,
							execution,
							executionGuard,
						);
					return {
						allowed: true,
						settlementMode: "managed",
						reservationId: null,
						expiresAt: null,
						estimatedCredits: null,
					};
				},
			);
	const providers = {
		...platformRunnerPolicy.providers,
		"gateway/test": {
			name: "Test gateway",
			kind: "gateway",
			enabled: true,
			billing: "Own gateway",
			gateway: {
				type: "openai-compatible",
				baseUrl: "https://gateway.example.com/v1",
				keySecretRef: "TEST_GATEWAY_KEY",
			},
			models: { "gateway-model": {} },
		},
		"key/google": {
			name: "Google",
			kind: "api_key",
			enabled: true,
			billing: "Own key",
			apiKey: { vendor: "google", secretRef: "TEST_GOOGLE_KEY" },
			chatProviders: ["google"],
			models: { "gemini-test": {} },
		},
	} satisfies NonNullable<OrganizationRunnerPolicy["providers"]>;

	it.each([
		{ preference: googleRef, providerId: "key/google", denial: null },
		{ preference: undefined, providerId: "gateway/test", denial: null },
		{
			preference: googleRef,
			providerId: "key/google",
			denial: "provider_key_unavailable",
		},
		{
			preference: googleRef,
			providerId: "key/google",
			denial: "provider_spend_limit_reached",
		},
	])(
		"admits $providerId with preference $preference (denial: $denial)",
		async ({ preference, providerId, denial }) => {
			const core = await migratedCoreFixture();
			await seedCoreOrganizations(core.db, organizationId);
			const env = {
				CORE_STORE: "postgres",
				CORE_DATABASE_URL: core.url,
				TEDIX_BILLING_SETTLEMENT_MODE: "managed",
				SECRETS_MASTER_KEY: btoa("a".repeat(32)),
			};
			const google = providerId === "key/google";
			const sourceProviders =
				denial === "provider_spend_limit_reached"
					? {
							...providers,
							"key/google": {
								...providers["key/google"],
								monthlySpendLimitUsd: 0,
							},
						}
					: providers;
			for (const name of denial === "provider_key_unavailable"
				? ["TEST_GATEWAY_KEY"]
				: ["TEST_GATEWAY_KEY", "TEST_GOOGLE_KEY"]) {
				await createOrgSecret(core.db, {
					name,
					organizationId,
					encryptedValue: await encryptSecret(
						env.SECRETS_MASTER_KEY,
						organizationId,
						"test-credential",
					),
				});
			}
			const policy: OrganizationRunnerPolicy = {
				...platformRunnerPolicy,
				tedixCredits:
					preference && denial !== "provider_key_unavailable"
						? "off"
						: undefined,
				providerFallback: "tedix_included",
				backgroundModelRef: preference,
				sourceOrder: ["gateway/test", "key/google"],
				providers: sourceProviders,
			};
			vi.spyOn(publishedCatalog, "getPublishedModelCatalog").mockResolvedValue({
				...catalog,
				defaults: { kernelRouteModelRef: "azure-openai/gpt-5.6-luna" },
			});
			vi.spyOn(runnerPolicy, "getOrganizationRunnerPolicy").mockResolvedValue(
				policy,
			);
			vi.spyOn(inferenceReads, "startInferenceReads").mockReturnValue(
				{} as never,
			);
			vi.spyOn(runnerPolicy, "getOrganizationProviders").mockResolvedValue(
				providers,
			);
			const budget = mockBudget();
			const admit = vi.spyOn(inferenceAdmission, "authorizeRuntimeInference");
			const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				Response.json(
					google
						? {
								candidates: [
									{
										content: { parts: [{ text: "copy" }] },
										finishReason: "STOP",
									},
								],
								usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 },
							}
						: {
								choices: [
									{ message: { content: "copy" }, finish_reason: "stop" },
								],
								usage: { prompt_tokens: 5, completion_tokens: 1 },
							},
				),
			);
			try {
				const onModelRef = vi.fn();
				const text = await withCoreStore(env, () =>
					runDecisionCardCopyModel({ env } as never, "prompt", {
						orgId: organizationId,
						maxTokens: 100,
						timeoutMs: 10_000,
						system: "Rewrite",
						rewriteInstruction: "Keep it short",
						onModelRef,
					}),
				);
				const { rows: executions } = await core.engine.query(
					"SELECT id, organization_id, provider, provider_key_id, settlement_mode, billing_reservation_id FROM provider_execution_attempts",
				);
				if (denial) {
					expect(admit).toHaveBeenCalledOnce();
					await expect(admit.mock.results[0]?.value).resolves.toMatchObject({
						allowed: false,
						code: denial,
					});
					expect(text).toBeNull();
					expect(onModelRef).not.toHaveBeenCalled();
					expect(sent).not.toHaveBeenCalled();
					expect(budget).not.toHaveBeenCalled();
					expect(executions).toEqual([]);
					return;
				}
				expect(text).toBe("copy");
				expect(onModelRef).toHaveBeenCalledWith(
					google ? googleRef : gatewayRef,
				);
				expect(budget).toHaveBeenCalledWith(
					expect.objectContaining({ tenantPaid: true }),
				);
				expect(sent).toHaveBeenCalledOnce();
				const [target, init] = sent.mock.calls[0]!;
				const outbound = new Request(target, init);
				expect(outbound.url).toBe(
					google
						? "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent"
						: "https://gateway.example.com/v1/chat/completions",
				);
				if (google) {
					expect(outbound.headers.get("x-goog-api-key")).toBe(
						"test-credential",
					);
					expect(outbound.headers.has("cf-aig-authorization")).toBe(false);
					expect(outbound.redirect).toBe("manual");
				}
				expect(executions).toEqual([
					{
						id: expect.any(String),
						organization_id: organizationId,
						provider: google ? "google-ai-studio" : "tenant",
						provider_key_id: providerId,
						settlement_mode: "external",
						billing_reservation_id: null,
					},
				]);
				expect(
					(
						await core.engine.query(
							"SELECT org_id, provider, cost_reason, input_tokens::int, output_tokens::int FROM tedi_call_costs",
						)
					).rows,
				).toEqual([
					{
						org_id: organizationId,
						provider: google ? "google-ai-studio" : "tenant",
						cost_reason: "tenant_paid",
						input_tokens: 5,
						output_tokens: 1,
					},
				]);
			} finally {
				vi.restoreAllMocks();
			}
		},
	);

	it("settles workspace gateway calls once across EOF and disconnects before and after usage", async () => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, organizationId);
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			SECRETS_MASTER_KEY: btoa("a".repeat(32)),
		} as const;
		await createOrgSecret(core.db, {
			name: "TEST_GATEWAY_KEY",
			organizationId,
			encryptedValue: await encryptSecret(
				env.SECRETS_MASTER_KEY,
				organizationId,
				"test-credential",
			),
		});
		const baseUrl =
			"https://gateway.ai.cloudflare.com/v1/fixture/vertex/compat";
		const deployment = "gemini-3.1-flash-lite";
		const ref = `gateway/test/${deployment}`;
		const configured = {
			...providers,
			"gateway/test": {
				...providers["gateway/test"],
				gateway: { ...providers["gateway/test"].gateway, baseUrl },
				models: { [deployment]: { cost: { input: 0.25, output: 1.5 } } },
			},
		};
		vi.spyOn(runnerPolicy, "getOrganizationProviders").mockResolvedValue(
			configured,
		);
		mockBudget();
		const encoder = new TextEncoder();
		const workspaceId = crypto.randomUUID();
		try {
			for (const end of ["eof", "late", "early"] as const) {
				const turnId = crypto.randomUUID();
				const abort = new AbortController();
				const upstream = new TransformStream<Uint8Array>();
				const writer = upstream.writable.getWriter();
				const send = (event: unknown) =>
					writer.write(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
				const outbound = Promise.withResolvers<Request>();
				const sent = vi
					.spyOn(globalThis, "fetch")
					.mockImplementation(async (request) => {
						outbound.resolve(request as Request);
						return new Response(upstream.readable, {
							headers: { "content-type": "text/event-stream" },
						});
					});
				const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
				const admission = apiInferenceAdmission(
					{
						authorizeWorkspaceInference: (
							request: AuthorizeWorkspaceInferenceInput,
						) => authorizeWorkspaceInference({ db: core.db, env, request }),
						recordGatewayUsage: (usage: RecordGatewayUsageInput) =>
							withCoreStore(env, () =>
								gatewayUsage.recordGatewayUsage(env, usage),
							),
					},
					{ waitUntil },
				);
				const model = createGatewayModel(
					{ organizationId, workspaceId, turnId },
					admission,
					ref,
					baseUrl,
				);
				const result = model
					.stream(
						{ messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] },
						{ signal: abort.signal },
					)
					.result();
				const request = await outbound.promise;
				const { executionId } = JSON.parse(
					request.headers.get("cf-aig-metadata")!,
				);
				expect(request.headers.get("cf-aig-collect-log-payload")).toBe("false");
				expect(await request.json()).toMatchObject({
					stream_options: { include_usage: true },
				});
				await send({
					model: deployment,
					choices: [{ index: 0, delta: { content: "OK" } }],
				});
				if (end !== "early") {
					await send({
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					});
					await send({
						choices: [],
						usage: { prompt_tokens: 79_110, completion_tokens: 9 },
					});
					await expect
						.poll(() => model.responseMetadata?.().usageReported)
						.toBe(true);
				}
				if (end === "eof") {
					await writer.close();
				} else if (end === "late") {
					await writer.write(encoder.encode("data: [DONE]\n\n"));
					// The SDK stops reading on [DONE], before the gateway's EOF.
					await expect(writer.closed).rejects.toBeUndefined();
				} else {
					abort.abort();
					await writer.abort(new Error("Fixture transport disconnected"));
				}
				expect(await result).toMatchObject({
					stopReason: end === "early" ? "aborted" : "stop",
					usage: {
						input: end === "early" ? 0 : 79_110,
						output: end === "early" ? 0 : 9,
					},
				});
				expect(model.responseMetadata?.().usageReported).toBe(end !== "early");
				expect(waitUntil).toHaveBeenCalledOnce();
				await waitUntil.mock.calls[0]![0];
				const { rows } = await core.engine.query(
					`SELECT e.settlement_mode, c.billing_reservation_id, c.success, c.cost_basis,
						c.cost_reason, c.estimated_cost_usd, c.input_tokens::int, c.output_tokens::int
					FROM provider_execution_attempts e LEFT JOIN tedi_call_costs c
						ON c.provider_execution_id = e.id AND c.run_id = e.run_id
					WHERE e.id = $1 AND e.run_id = $2`,
					[executionId, turnId],
				);
				expect(rows).toEqual([
					{
						settlement_mode: "external",
						billing_reservation_id: null,
						success: end !== "early",
						cost_basis: end === "early" ? "unknown" : "governed_estimate",
						cost_reason:
							end === "early" ? "missing_usage" : "provider_model_estimate",
						estimated_cost_usd: end === "early" ? null : 0.019791,
						input_tokens: end === "early" ? 0 : 79_110,
						output_tokens: end === "early" ? 0 : 9,
					},
				]);
				expect(sent).toHaveBeenCalledOnce();
				sent.mockRestore();
			}
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("streams kernel chat from the organization's gateway and records final token usage", async () => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, organizationId);
		const env = {
			...AZURE_ENV,
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			SECRETS_MASTER_KEY: btoa("a".repeat(32)),
		};
		await createOrgSecret(core.db, {
			name: "TEST_GATEWAY_KEY",
			organizationId,
			encryptedValue: await encryptSecret(
				env.SECRETS_MASTER_KEY,
				organizationId,
				"test-credential",
			),
		});
		let policy: OrganizationRunnerPolicy = {
			...platformRunnerPolicy,
			sourceOrder: ["gateway/test", "key/google"],
			providers,
		};
		// The published catalog has no gateway entry; Providers supplies it.
		vi.spyOn(publishedCatalog, "getPublishedModelCatalog").mockResolvedValue(
			catalog,
		);
		vi.spyOn(runnerPolicy, "getOrganizationRunnerPolicy").mockImplementation(
			async () => policy,
		);
		vi.spyOn(runnerPolicy, "getOrganizationProviders").mockImplementation(
			async () => policy.providers ?? {},
		);
		const budget = mockBudget();
		const admit = vi.spyOn(inferenceAdmission, "authorizeRuntimeInference");
		let upstream!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				upstream = controller;
			},
		});
		const encoder = new TextEncoder();
		const sendEvent = (event: unknown) =>
			upstream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
		const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(body, {
				headers: { "content-type": "text/event-stream" },
			}),
		);
		const prompt = [
			{
				role: "user" as const,
				content: [{ type: "text" as const, text: "hi" }],
			},
		];
		try {
			await withCoreStore(env, async () => {
				const selected = await configuredKernelModel(
					env,
					{ modelRef: gatewayRef },
					{ organizationId, runId: "run-1" },
				);
				expect(selected?.modelRef).toBe(gatewayRef);
				const model = selected!.model as Extract<
					LanguageModel,
					{ specificationVersion: "v2" }
				>;
				const reader = streamText({
					model: selected!.model,
					prompt: "hi",
					maxRetries: 0,
				}).textStream.getReader();
				sendEvent({ choices: [{ index: 0, delta: { content: "hello" } }] });
				expect(await reader.read()).toEqual({ value: "hello", done: false });
				sendEvent({ choices: [{ index: 0, delta: { content: " world" } }] });
				expect(await reader.read()).toEqual({ value: " world", done: false });
				sendEvent({
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				});
				sendEvent({
					choices: [],
					usage: { prompt_tokens: 5, completion_tokens: 2 },
				});
				upstream.enqueue(encoder.encode("data: [DONE]\n\n"));
				upstream.close();
				expect((await reader.read()).done).toBe(true);
				expect(admit.mock.calls[0]?.[0]).toMatchObject({
					plane: "organization_kernel",
					providerSource: {
						id: "gateway/test",
						modelRef: gatewayRef,
						kind: "gateway",
						gatewayBaseUrl: "https://gateway.example.com/v1",
					},
					request: {
						execution: { provider: "tenant", requestModel: gatewayRef },
					},
				});
				expect(budget).toHaveBeenCalledWith(
					expect.objectContaining({ tenantPaid: true }),
				);
				const [url, init] = sent.mock.calls[0]!;
				expect(String(url)).toBe(
					"https://gateway.example.com/v1/chat/completions",
				);
				expect(new Headers(init?.headers).get("authorization")).toBe(
					"Bearer test-credential",
				);
				expect(JSON.parse(String(init?.body))).toMatchObject({
					stream_options: { include_usage: true },
				});
				expect(
					(
						await core.engine.query(
							"SELECT provider, provider_key_id, settlement_mode, billing_reservation_id, run_id FROM provider_execution_attempts",
						)
					).rows,
				).toEqual([
					{
						provider: "tenant",
						provider_key_id: "gateway/test",
						settlement_mode: "external",
						billing_reservation_id: null,
						run_id: "run-1",
					},
				]);
				await expect
					.poll(
						async () =>
							(
								await core.engine.query(
									"SELECT org_id, cost_reason, input_tokens::int, output_tokens::int, success FROM tedi_call_costs",
								)
							).rows,
					)
					.toEqual([
						{
							org_id: organizationId,
							cost_reason: "tenant_paid",
							input_tokens: 5,
							output_tokens: 2,
							success: true,
						},
					]);

				// A gateway switched off after selection stops the next call at
				// admission; no other provider takes it over.
				policy = {
					...policy,
					providers: {
						...providers,
						"gateway/test": { ...providers["gateway/test"], enabled: false },
					},
				};
				await expect(model.doGenerate({ prompt })).rejects.toThrow(
					/model_route_unavailable/,
				);
				expect(sent).toHaveBeenCalledOnce();
			});
		} finally {
			vi.restoreAllMocks();
		}
	});
});

it("does not execute registered refs without their publication snapshot or arbitrary Azure deployments", () => {
	expect(selectKernelModel(AZURE_ENV)).toBeNull();
	expect(
		kernelModel(AZURE_ENV, { modelRef: "azure-openai/unregistered" }),
	).toBeNull();
});

it("does not fall through an unsupported registered Cloudflare id to Azure", () => {
	const config = modelCatalogConfig([
		modelCatalogEntry("cloudflare/auto"),
		modelCatalogEntry("azure-openai/gpt-5.6-luna"),
	]);
	config.entries[0] = {
		...config.entries[0]!,
		ref: "cloudflare/custom-router",
		modelId: "custom-router",
	};
	expect(
		selectKernelModel(
			AZURE_ENV,
			{ modelRef: "cloudflare/custom-router" },
			undefined,
			config,
		),
	).toBeNull();
});
