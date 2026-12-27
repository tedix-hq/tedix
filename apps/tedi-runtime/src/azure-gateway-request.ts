import {
	azureDirectExecutionIdentity,
	azureExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { reportEndedCallUsage } from "@tedix/workers-ai/ended-call-usage";
import { isDirectAzure } from "@tedix/workers-ai/azure-direct";
import {
	applyAiGatewayCustomCost,
	regionalAzureGatewayUrl,
	type ProviderBeforeDispatch,
} from "@tedix/workers-ai/gateway-transport";
import {
	aiGatewayRequestSignal,
	assertAiRequestSize,
	resolveAiRequestTimeoutMs,
} from "./ai-request-guard";
import { capOutputTokens } from "@tedix/api-contract/utils/output-token-limit";
import { authorizeInferenceEntitlement } from "./billing-reservation-client";
import { reportEndedCall } from "./billing-usage-client";
import {
	aigMetadataHeader,
	azureGatewayTransport,
	fetchAdmittedDirectAzure,
	type AigMetadata,
	type AzureChatEnv,
} from "./llm";
import {
	modelRequestTelemetry,
	assertResponsesRequest,
	type ModelRequestTelemetry,
} from "./model-request-telemetry";
import { requestInferenceOriginGuard } from "./runtime-inference-origin";

/** Route recognized Azure SDK endpoints through authenticated Gateway BYOK. */
export function azureGatewayRequest(
	original: string,
	providerRoot: string | undefined,
	body: unknown,
) {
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
		url.hash
	)
		throw new Error(
			"Refusing Azure request that cannot be routed through AI Gateway",
		);
	if (url.pathname === "/openai/v1/responses" && !url.search) {
		const value = typeof body === "string" ? JSON.parse(body) : null;
		if (!value || typeof value.model !== "string" || !value.model.trim())
			throw new Error("Responses request is missing its deployment");
		return {
			api: "responses" as const,
			model: value.model,
			url: providerRoot
				? `${providerRoot}/${resource}/openai/v1/responses`
				: url.href,
		};
	}
	throw new Error(
		"Refusing Azure request that cannot be routed through AI Gateway",
	);
}

export function gatewayFetch(
	env: AzureChatEnv,
	metadata?: AigMetadata,
	inspectRequest?: (request: ModelRequestTelemetry) => void,
	beforeDispatch?: ProviderBeforeDispatch,
): typeof fetch {
	const transport = azureGatewayTransport(env);
	return async (input, init) => {
		const requestGuard = requestInferenceOriginGuard(beforeDispatch);
		const original =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const body =
			init?.body ??
			(input instanceof Request && input.body
				? await input.clone().text()
				: undefined);
		const { url: rewritten, model } = azureGatewayRequest(
			original,
			transport?.providerRoot,
			body,
		);
		const wire = modelRequestTelemetry(rewritten, body);
		assertResponsesRequest(wire);

		// The facet validates SDK option serialization before reserving spend.
		inspectRequest?.(wire);
		const signal = aiGatewayRequestSignal(
			[init?.signal, input instanceof Request ? input.signal : undefined],
			resolveAiRequestTimeoutMs(env.TEDI_AI_REQUEST_TIMEOUT_MS),
		);
		signal.throwIfAborted();
		assertAiRequestSize(body, env.TEDI_MAX_AI_REQUEST_BYTES);
		const reservedMetadata = await authorizeInferenceEntitlement(env, {
			metadata,
			execution: transport
				? azureExecutionIdentity({
						url: rewritten,
						model,
						accountId: env.AI_GATEWAY_ACCOUNT_ID,
						gatewayId: env.AI_GATEWAY_LLM_ID,
						transportKind: transport.kind,
					})
				: azureDirectExecutionIdentity(model, "azure-responses"),
			body,
			beforeDispatch: requestGuard,
			signal,
			capsOutput: true,
		});
		if (isDirectAzure(reservedMetadata.execution)) {
			if (typeof body !== "string")
				throw new Error("Azure Responses requires a JSON body");
			return fetchAdmittedDirectAzure(env, reservedMetadata, body, signal);
		}
		if (!transport)
			throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
		const send = azureGatewayTransport(
			env,
			reservedMetadata.beforeDispatch,
		)!.fetch;
		const metaHeader = aigMetadataHeader(reservedMetadata.attribution);
		const headers = azureGatewayByokHeaders(
			init?.headers ?? (input instanceof Request ? input.headers : undefined),
			transport.authorization,
			metaHeader,
		);
		const providerUrl = reservedMetadata.restricted
			? regionalAzureGatewayUrl(rewritten, reservedMetadata.execution)
			: rewritten;
		reservedMetadata.applyProviderCredential(headers);
		applyAiGatewayCustomCost(headers, reservedMetadata.receipt.providerRate);
		if (reservedMetadata.restricted) init = { ...init, redirect: "manual" };
		signal.throwIfAborted();
		const { maxOutputTokens } = reservedMetadata.receipt;
		const response = await send(
			typeof input === "string" || input instanceof URL
				? providerUrl
				: new Request(providerUrl, input),
			{
				...init,
				headers,
				body:
					maxOutputTokens === undefined
						? body
						: capOutputTokens(body as string, maxOutputTokens),
				signal,
			},
		);
		if (
			reservedMetadata.restricted &&
			response.status >= 300 &&
			response.status < 400
		) {
			await response.body?.cancel();
			throw new Error(
				`Azure OpenAI redirect rejected (HTTP ${response.status})`,
			);
		}
		const { reservationId, executionId } = reservedMetadata.receipt;
		const organizationId = reservedMetadata.attribution.orgId;
		if (!reservationId || !organizationId) return response;
		return reportEndedCallUsage(
			response,
			{ organizationId, executionId },
			(usage) => reportEndedCall(env, usage),
		);
	};
}

export function azureGatewayByokHeaders(
	source: HeadersInit | undefined,
	aigToken: string,
	metadataHeader?: string | null,
): Headers {
	const headers = new Headers(source);
	if (metadataHeader) headers.set("cf-aig-metadata", metadataHeader);
	headers.set("cf-aig-authorization", `Bearer ${aigToken}`);
	// Missing stored BYOK credentials must fail rather than change the payer.
	headers.set("cf-aig-no-wholesale", "true");
	headers.delete("api-key");
	return headers;
}
