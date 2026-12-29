import { createAzure } from "@ai-sdk/azure";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	azureDirectExecutionIdentity,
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
} from "./billing-execution";
import { reserveKernelBilling } from "./billing-reservation";
import { observeApiResponse } from "../../../services/ended-call-report";
import {
	kernelGatewayMetadata,
	type KernelGatewayContext,
} from "./gateway-attribution";
import type { KernelEnv } from "./llm";
import {
	fetchDirectAzure,
	isDirectAzure,
} from "@tedix/workers-ai/azure-direct";
import { coreDb } from "@tedix/db/core-store/scope";
import { recordProviderKeyUsage } from "../../../services/provider-key-usage";
import type { FleetAuthorityEnv } from "../../../lib/fleet-authority";

export function fetchKernelDirectAzure(
	env: FleetAuthorityEnv,
	context: KernelGatewayContext,
	execution: ProviderExecutionIdentity,
	body: string,
	signal?: AbortSignal | null,
) {
	const headers = new Headers();
	applyKernelProviderCredential(context, headers);
	return fetchDirectAzure({
		execution,
		apiKey: headers.get("api-key"),
		body,
		signal,
		usage: {
			organizationId: context.organizationId!,
			executionId: context.executionId!,
		},
		recordUsage: async (request) => {
			await recordProviderKeyUsage({ db: coreDb(env), env, request });
		},
	});
}

/**
 * Custom fetch that routes the kernel's AI-SDK Azure calls through the
 * Cloudflare AI Gateway and tags them `surface:kernel`. Mirrors
 * `apps/tedi-runtime/src/azure-gateway-request.ts` `gatewayFetch`: the SDK builds
 * the Azure URL and we deterministically rewrite it to the proven
 * gateway provider path rather than guessing the SDK's URL builder. Fail-safe:
 * platform calls require the gateway and tenant calls use their admitted endpoint.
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

export function kernelGatewayFetch(
	env: KernelEnv,
	gatewayContext?: KernelGatewayContext | string,
): typeof fetch | undefined {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const transport = resolveAiGatewayTransport(
		env,
		gatewayId ?? "",
		"azure-openai",
	);
	const ownsAzure =
		typeof gatewayContext === "object" &&
		gatewayContext.ownKeyVendors?.has("azure-openai");
	if (!transport && !ownsAzure) return undefined;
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
		const gatewayUrl = transport
			? `${transport.providerRoot}/${resource}/openai/v1/responses`
			: null;
		const reservedContext = await reserveKernelBilling(env, {
			context: gatewayContext,
			execution: gatewayUrl
				? azureExecutionIdentity({
						url: gatewayUrl,
						model,
						accountId: env.AI_GATEWAY_ACCOUNT_ID,
						gatewayId: env.AI_GATEWAY_LLM_ID,
						transportKind: transport?.kind ?? "https",
					})
				: azureDirectExecutionIdentity(model, "azure-responses"),
			body,
		});
		const regionalExecution = kernelRegionalExecution(reservedContext);
		if (regionalExecution && isDirectAzure(regionalExecution))
			return fetchKernelDirectAzure(
				env,
				reservedContext,
				regionalExecution,
				body as string,
				init?.signal ?? (input instanceof Request ? input.signal : undefined),
			);
		if (!transport || !gatewayUrl)
			throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
		const sourceHeaders =
			init?.headers ?? (input instanceof Request ? input.headers : undefined);
		const headers = azureGatewayByokHeaders(
			sourceHeaders,
			transport.authorization,
			reservedContext,
		);
		applyAiGatewayCustomCost(headers, kernelProviderRate(reservedContext));
		const providerUrl = regionalExecution
			? regionalAzureGatewayUrl(gatewayUrl, regionalExecution)
			: gatewayUrl;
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
		return observeApiResponse(env, reservedContext, response);
	};
}

/**
 * Resolve the Azure resource root (no trailing slash, no `/openai` suffix) from
 * the platform configuration. An organization key can also route without it:
 * admission replaces the placeholder with the admitted key's resource.
 */
function resolveAzureBaseUrl(
	env: KernelEnv,
	context: KernelGatewayContext,
): string | null {
	const explicit = env.AZURE_OPENAI_BASE_URL?.trim();
	if (explicit) return explicit.replace(/\/+$/, "");
	const resource = env.AZURE_OPENAI_RESOURCE?.trim();
	if (resource) return `https://${resource}.openai.azure.com`;
	return context.ownKeyVendors?.has("azure-openai")
		? `https://${AZURE_ORGANIZATION_KEY_RESOURCE}.openai.azure.com`
		: null;
}

export function kernelAzureModel(
	env: KernelEnv,
	gatewayContext: KernelGatewayContext,
	deployment: string,
) {
	const baseURL = resolveAzureBaseUrl(env, gatewayContext);
	const gatewayFetch = kernelGatewayFetch(env, gatewayContext);
	if (!baseURL || !gatewayFetch) return null;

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
