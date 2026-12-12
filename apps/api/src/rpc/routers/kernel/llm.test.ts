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
