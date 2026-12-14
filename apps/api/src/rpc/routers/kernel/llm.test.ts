import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import * as publishedCatalog from "@tedix/db/queries/model-catalog";
import * as runnerPolicy from "@tedix/db/queries/runner-policy";
import * as inferenceAdmission from "../../../services/runtime-entitlement-admission";
import * as providerKeyUsage from "../../../services/provider-key-usage";
import type { LanguageModel } from "ai";
import { describe, expect, it, vi } from "vite-plus/test";
import { kernelGatewayMetadata } from "./gateway-attribution";
import {
	azureGatewayByokHeaders,
	configuredKernelRouteModel,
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
	const env = {
		DB: {} as D1Database,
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
		const result = await model.doGenerate({
			prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
		});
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

it("uses the saved own-key background model with credits off, including on route operations", async () => {
	const vendor = "anthropic";
	const modelRef = "anthropic/org-title-model";
	const policy: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		tedixCredits: "off",
		backgroundModelRef: modelRef,
		providers: {
			"key/anthropic": {
				name: "Anthropic",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				apiKey: { vendor, secretRef: "PROVIDER_ANTHROPIC_KEY" },
				chatProviders: [vendor],
				models: { "org-title-model": {} },
			},
		},
	};
	const catalogRead = vi.spyOn(publishedCatalog, "getPublishedModelCatalog");
	const policyRead = vi.spyOn(runnerPolicy, "getOrganizationRunnerPolicy");
	catalogRead.mockResolvedValue({
		...catalog,
		defaults: { kernelRouteModelRef: "azure-openai/gpt-5.6-luna" },
	});
	policyRead.mockResolvedValue(policy);
	try {
		const env = { ...AZURE_ENV, DB: {} as D1Database };
		const context = { organizationId: "test-org", runId: "test-run" };
		const selected = await configuredKernelRouteModel(
			env,
			context,
			"azure-openai/gpt-6.1-sol",
		);
		expect(policyRead).toHaveBeenCalledWith(expect.anything(), "test-org");
		expect(selected?.modelRef).toBe(modelRef);
		expect(selected?.forOperation().pricingIdentity).toMatchObject({
			provider: vendor,
			requestModel: "org-title-model",
		});
		policyRead.mockResolvedValue({
			...policy,
			providers: {},
		});
		await expect(configuredKernelRouteModel(env, context)).resolves.toBeNull();
		policyRead.mockResolvedValue(undefined);
		await expect(
			configuredKernelRouteModel(env, context),
		).resolves.toMatchObject({
			modelRef: "azure-openai/gpt-5.6-luna",
		});
	} finally {
		catalogRead.mockRestore();
		policyRead.mockRestore();
	}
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
