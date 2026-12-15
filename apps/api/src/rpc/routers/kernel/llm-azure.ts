import { createAzure } from "@ai-sdk/azure";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { isLocalDemoProject, isLoopbackUrl } from "@tedix/auth/local-demo";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import {
	buildModelRef,
	resolveModelSelection,
	type ModelOverride,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	azureExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	applyAiGatewayCustomCost,
	regionalAzureGatewayUrl,
	resolveAiGatewayTransport,
} from "@tedix/workers-ai/gateway-transport";
import {
	applyKernelProviderCredential,
	kernelProviderRate,
	kernelRegionalExecution,
	reserveKernelBilling,
} from "./billing-reservation";
import {
	kernelGatewayMetadata,
	type KernelGatewayContext,
} from "./gateway-attribution";
import type { KernelEnv } from "./llm";

/**
 * Custom fetch that routes the kernel's AI-SDK Azure calls through the
 * Cloudflare AI Gateway and tags them `surface:kernel`. Mirrors
 * `apps/tedi-runtime/src/ai-sdk-adapter.ts` `gatewayFetch`: the SDK builds the
 * SDK-produced Azure URL and we deterministically rewrite it to the proven
 * gateway provider path rather than guessing the SDK's URL builder. Fail-safe:
 * missing Gateway configuration or a non-matching URL fails closed.
 */
export function azureGatewayByokHeaders(
	source: HeadersInit | undefined,
	aigToken: string,
	gatewayContext?: KernelGatewayContext | string,
): Headers {
	const headers = new Headers(source);
	headers.set(
		"cf-aig-metadata",
		JSON.stringify(kernelGatewayMetadata(gatewayContext)),
	);
	headers.set("cf-aig-authorization", `Bearer ${aigToken}`);
	// Missing stored BYOK credentials must fail rather than change the payer.
	headers.set("cf-aig-no-wholesale", "true");
	headers.delete("api-key");
	return headers;
}

function localInferenceProxyUrl(env: KernelEnv): string | null {
	const value = env.TEDIX_LOCAL_INFERENCE_PROXY_URL?.trim();
	return value &&
		env.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
		isLocalDemoProject(env.DESCOPE_PROJECT_ID) &&
		isLoopbackUrl(value)
		? value.replace(/\/+$/, "")
		: null;
}

export function kernelGatewayFetch(
	env: KernelEnv,
	gatewayContext?: KernelGatewayContext | string,
): typeof fetch | undefined {
	const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const localProxy = localInferenceProxyUrl(env);
	if (!accountId || !gatewayId) return undefined;
	// The loopback maintainer bridge terminates a public-shaped gateway URL, so
	// it is HTTPS-only by construction and never resolves a binding transport.
	const transport = localProxy
		? null
		: resolveAiGatewayTransport(env, gatewayId, "azure-openai");
	// The gateway is authenticated; no direct provider fallback is allowed.
	if (!transport && !localProxy) return undefined;
	const prefix = `${transport?.providerRoot ?? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/azure-openai`}/`;
	const aigToken = transport?.authorization;
	const send = transport?.fetch ?? fetch;
	return async (input, init) => {
		const original =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const url = new URL(original);
		const resource = /^([a-zA-Z0-9-]+)\.openai\.azure\.com$/.exec(
			url.hostname,
		)?.[1];
		if (
			url.protocol !== "https:" ||
			!resource ||
			url.port ||
			url.username ||
			url.password ||
			url.hash ||
			url.pathname !== "/openai/v1/responses" ||
			url.search
		) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message:
					"Refusing Azure request that cannot be routed through AI Gateway",
			});
		}
		const body =
			typeof input === "string" || input instanceof URL
				? init?.body
				: (init?.body ??
					(input instanceof Request && input.body
						? await input.clone().text()
						: undefined));
		const payload = typeof body === "string" ? JSON.parse(body) : null;
		if (
			!payload ||
			typeof payload.model !== "string" ||
			!payload.model.trim()
		) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Responses request is missing its deployment",
			});
		}
		const model = payload.model;
		const gatewayUrl = `${prefix}${resource}/openai/v1/responses`;
		const rewritten = localProxy
			? `${localProxy}${new URL(gatewayUrl).pathname}`
			: gatewayUrl;
		const reservedContext = await reserveKernelBilling(env, {
			context: gatewayContext,
			execution: azureExecutionIdentity({
				url: gatewayUrl,
				model,
				accountId: env.AI_GATEWAY_ACCOUNT_ID,
				gatewayId: env.AI_GATEWAY_LLM_ID,
				transportKind: transport?.kind ?? "https",
			}),
			body,
		});
		const sourceHeaders =
			init?.headers ?? (input instanceof Request ? input.headers : undefined);
		const headers = aigToken
			? azureGatewayByokHeaders(sourceHeaders, aigToken, reservedContext)
			: new Headers(sourceHeaders);
		if (!aigToken) {
			headers.set(
				"cf-aig-metadata",
				JSON.stringify(kernelGatewayMetadata(reservedContext)),
			);
			headers.delete("api-key");
			headers.delete("cf-aig-authorization");
		}
		applyAiGatewayCustomCost(headers, kernelProviderRate(reservedContext));
		const regionalExecution = kernelRegionalExecution(reservedContext);
		const providerUrl = regionalExecution
			? regionalAzureGatewayUrl(rewritten, regionalExecution)
			: rewritten;
		if (applyKernelProviderCredential(reservedContext, headers))
			init = { ...init, redirect: "manual" };
		// Unrestricted requests keep Gateway BYOK; regional requests use the organization key.
		const response = await send(
			typeof input === "string" || input instanceof URL
				? providerUrl
				: new Request(providerUrl, input),
			{ ...init, headers, body },
		);
		if (regionalExecution && response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw baseErrorConstructors.BAD_GATEWAY({
				message: `Azure OpenAI redirect rejected (HTTP ${response.status})`,
			});
		}
		return response;
	};
}

/**
 * Resolve the Azure resource root (no trailing slash, no `/openai` suffix) from
 * either an explicit base URL or a resource name. Without Tedix's own resource
 * the call names the organization-key placeholder: admission replaces it with
 * the resource of the organization's Azure key or refuses the call.
 */
function resolveAzureBaseUrl(env: KernelEnv): string {
	const explicit = env.AZURE_OPENAI_BASE_URL?.trim();
	if (explicit) return explicit.replace(/\/+$/, "");
	const resource =
		env.AZURE_OPENAI_RESOURCE?.trim() || AZURE_ORGANIZATION_KEY_RESOURCE;
	return `https://${resource}.openai.azure.com`;
}

export function kernelAzureModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	modelId: string,
	effectiveOverride: ModelOverride | { modelRef?: unknown },
	catalog?: ModelCatalogConfig,
) {
	const gatewayFetch = kernelGatewayFetch(env, gatewayContext);
	if (!gatewayFetch) return null;

	const baseURL = resolveAzureBaseUrl(env);

	// The registered catalog entry names the deployment; Tedix's own deployment
	// is only the default for a selection that names none.
	const envDeployment = env.AZURE_CHAT_DEPLOYMENT?.trim();
	let deployment = envDeployment || modelId;
	if (effectiveOverride) {
		const selection = resolveModelSelection({
			defaultRef: buildModelRef("azure-openai", deployment),
			override: effectiveOverride,
			availableProviders: new Set(["azure-openai"]),
			catalog: catalog?.entries,
		});
		if (
			selection?.source === "override" &&
			selection.provider === "azure-openai"
		) {
			deployment = selection.modelId;
		}
	}

	const azure = createAzure({
		// createAzure requires a non-empty SDK credential even though gatewayFetch
		// removes it on the BYOK path before the request leaves the Worker.
		apiKey: "cloudflare-ai-gateway-byok",
		baseURL: `${baseURL}/openai/v1`,
		fetch: gatewayFetch,
	});

	// Responses supports tool-enabled GPT-6 with model-specific reasoning settings.
	const transport = resolveAiGatewayTransport(
		env,
		env.AI_GATEWAY_LLM_ID ?? "",
		"azure-openai",
	);
	let pricingIdentity: ProviderExecutionIdentity | null = null;
	if (transport)
		pricingIdentity = azureExecutionIdentity({
			url: `${transport.providerRoot}/${new URL(baseURL).hostname.split(".")[0]}/openai/v1/responses`,
			model: deployment,
			accountId: env.AI_GATEWAY_ACCOUNT_ID,
			gatewayId: env.AI_GATEWAY_LLM_ID,
			transportKind: transport.kind,
		});
	return {
		model: wrapLanguageModel({
			model: azure.responses(deployment),
			middleware: [
				{
					transformParams: async ({ params }) => ({
						...params,
						tools: params.tools?.map((entry) =>
							entry.type === "function" && entry.strict == null
								? { ...entry, strict: false }
								: entry,
						),
					}),
				},
				defaultSettingsMiddleware({
					settings: {
						providerOptions: {
							azure: {
								store: false,
								include: ["reasoning.encrypted_content"],
								// Luna supports none; Sol/Astra require reasoning.
								...(deployment === "gpt-6-luna"
									? { reasoningEffort: "none" }
									: {}),
							},
						},
					},
				}),
			],
		}),
		pricingIdentity,
	};
}
