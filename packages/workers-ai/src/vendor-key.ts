import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import {
	vendorKeyExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	assertProviderDispatchReady,
	resolveAiGatewayTransport,
	type AiGatewayTransportEnv,
	type ProviderBeforeDispatch,
} from "./gateway-transport";

export const VENDOR_KEY_MODEL_PROVIDERS = [
	"anthropic",
	"openai",
	"google",
] as const;
export type VendorKeyModelProvider =
	(typeof VENDOR_KEY_MODEL_PROVIDERS)[number];

export function isVendorKeyModelProvider(
	provider: string,
): provider is VendorKeyModelProvider {
	return VENDOR_KEY_MODEL_PROVIDERS.some((vendor) => vendor === provider);
}

/** Admission supplies the organization's own key for each call through AI Gateway. */
export function vendorKeyGatewayRoute(
	env: AiGatewayTransportEnv & { AI_GATEWAY_LLM_ID?: string },
	provider: VendorKeyModelProvider,
	model: string,
) {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const gatewayAccountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	if (!gatewayId || !gatewayAccountId) return null;
	// Gemini places the model in the request path, so accept only one model name.
	if (provider === "google" && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model))
		return null;
	const vendor = provider === "google" ? "google-ai-studio" : provider;
	const transport = resolveAiGatewayTransport(env, gatewayId, vendor);
	if (!transport) return null;
	const execution = vendorKeyExecutionIdentity({
		provider: vendor,
		model,
		gatewayAccountId,
		gatewayId,
		transportKind: transport.kind,
	});
	// The gateway already includes /v1 for OpenAI.
	const baseURL =
		transport.providerRoot +
		(provider === "google" ? "/v1beta" : provider === "anthropic" ? "/v1" : "");
	return { provider, transport, execution, baseURL };
}

export function vendorKeyGatewayModel(
	route: NonNullable<ReturnType<typeof vendorKeyGatewayRoute>>,
	authorize: (input: {
		execution: ProviderExecutionIdentity;
		body: string;
		signal: AbortSignal | null | undefined;
	}) => Promise<{
		metadata: string;
		signal?: AbortSignal;
		beforeDispatch?: ProviderBeforeDispatch;
		/** Sets the organization's key on the request. */
		applyProviderCredential: (headers: Headers) => void;
		/** Whether admission handed out the organization's key. */
		hasKey: boolean;
	}>,
) {
	const { provider, baseURL, execution, transport } = route;
	const model = execution.requestModel;
	const endpoints =
		provider === "google"
			? [
					`${baseURL}/models/${model}:generateContent`,
					`${baseURL}/models/${model}:streamGenerateContent?alt=sse`,
				]
			: [`${baseURL}/${provider === "anthropic" ? "messages" : "responses"}`];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = String(input);
		const body = init?.body;
		if (
			!endpoints.includes(url) ||
			init?.method !== "POST" ||
			typeof body !== "string"
		)
			throw new Error(`Unexpected ${provider} SDK request`);
		const payload = JSON.parse(body);
		if (provider !== "google" && payload.model !== model)
			throw new Error(`${provider} request does not match its execution model`);
		// models.dev rates cover standard inference and five-minute cache writes.
		if (
			(payload.service_tier && payload.service_tier !== "auto") ||
			/"ttl"\s*:\s*"1h"/.test(body)
		)
			throw new Error(`Unsupported ${provider} service tier or cache duration`);
		init.signal?.throwIfAborted();
		const admitted = await authorize({ execution, body, signal: init.signal });
		if (!admitted.hasKey)
			throw new Error(`${provider} calls need the organization's own key`);
		const headers = new Headers(init.headers);
		for (const name of [...headers.keys()]) {
			if (name.startsWith("cf-aig-")) headers.delete(name);
		}
		admitted.applyProviderCredential(headers);
		headers.set("cf-aig-authorization", `Bearer ${transport.authorization}`);
		headers.set("cf-aig-metadata", admitted.metadata);
		headers.set("cf-aig-collect-log", "true");
		assertProviderDispatchReady(admitted.beforeDispatch);
		const signal = admitted.signal ?? init.signal;
		signal?.throwIfAborted();
		return transport.fetch(url, {
			...init,
			headers,
			signal,
			// Workers rejects `redirect: "error"` with a TypeError before dispatch;
			// "manual" returns a redirect as a non-ok response the SDK rejects.
			redirect: "manual",
		});
	};
	// The SDK's own key never leaves the Worker: the fetch above replaces it.
	const options = { baseURL, apiKey: "organization-key", fetch: fetchImpl };
	const languageModel =
		provider === "anthropic"
			? createAnthropic(options)(model)
			: provider === "google"
				? createGoogle(options).chat(model)
				: createOpenAI({ ...options, name: "openai" }).responses(model);
	return wrapLanguageModel({
		model: languageModel,
		middleware: defaultSettingsMiddleware({
			settings: { maxOutputTokens: 4096 },
		}),
	});
}
