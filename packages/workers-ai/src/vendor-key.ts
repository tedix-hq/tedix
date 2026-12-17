import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import type {
	ProviderExecutionIdentity,
	VendorKeyProvider,
} from "@tedix/api-contract/schemas/provider-execution";
import { fetchDirectVendorKey } from "./customer-gateway";
import {
	assertProviderDispatchReady,
	resolveVendorKeyRoute,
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

/** Admission supplies the organization's own key for each call. */
export function vendorKeyRoute(
	env: AiGatewayTransportEnv & { AI_GATEWAY_LLM_ID?: string },
	provider: VendorKeyModelProvider,
	model: string,
) {
	const vendor: VendorKeyProvider =
		provider === "google" ? "google-ai-studio" : provider;
	const route = resolveVendorKeyRoute(env, vendor, model);
	if (!route) return null;
	const baseURL =
		route.providerRoot +
		(provider === "google" ? "/v1beta" : provider === "anthropic" ? "/v1" : "");
	return { ...route, provider, vendor, baseURL };
}

export function vendorKeyModel(
	route: NonNullable<ReturnType<typeof vendorKeyRoute>>,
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
		recordDirectUsage?: Parameters<typeof fetchDirectVendorKey>[2];
	}>,
) {
	const { provider, vendor, baseURL, execution, transport } = route;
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
		assertProviderDispatchReady(admitted.beforeDispatch);
		const signal = admitted.signal ?? init.signal;
		signal?.throwIfAborted();
		if (!transport) {
			if (!admitted.recordDirectUsage)
				throw new Error("Direct vendor usage recorder was not admitted");
			return fetchDirectVendorKey(
				new Request(url, { ...init, headers, signal }),
				vendor,
				admitted.recordDirectUsage,
			);
		}
		headers.set("cf-aig-authorization", `Bearer ${transport.authorization}`);
		headers.set("cf-aig-metadata", admitted.metadata);
		headers.set("cf-aig-collect-log", "true");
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
