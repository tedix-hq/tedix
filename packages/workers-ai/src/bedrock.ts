import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { AwsV4Signer } from "aws4fetch";
import {
	bedrockExecutionIdentity,
	bedrockExecutionRegion,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	assertProviderDispatchReady,
	resolveAiGatewayTransport,
	resolveBedrockGateway,
	type BedrockEnv,
	type ProviderBeforeDispatch,
} from "./gateway-transport";

/**
 * The Bedrock route through Tedix's AI Gateway. Only the gateway transport is
 * required: an organization's own key brings its AWS account and region, and
 * admission swaps them in. The platform account and region describe only
 * Tedix-paid Bedrock, so their absence never refuses an own-key call.
 */
export function bedrockGatewayRoute(
	env: BedrockEnv,
	model: string,
	source: "platform" | "admission" = "platform",
) {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const gatewayAccountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const transport =
		gatewayId && gatewayAccountId
			? resolveAiGatewayTransport(env, gatewayId, "aws-bedrock")
			: null;
	if (!transport || !gatewayId || !gatewayAccountId) return null;
	const platform = source === "platform" ? resolveBedrockGateway(env) : null;
	const region = platform?.region ?? "us-east-1";
	const execution = bedrockExecutionIdentity({
		gatewayId,
		gatewayAccountId,
		account: platform?.account ?? "000000000000",
		region,
		model,
		transportKind: transport.kind,
	});
	const messages = execution.apiKind === "bedrock-messages";
	const baseURL = `${transport.providerRoot}/${messages ? `bedrock-mantle/${region}/anthropic/v1` : `bedrock-runtime/${region}`}`;
	return {
		transport,
		execution,
		messages,
		baseURL,
		tedixPaid: platform !== null,
	};
}

/** The organization's own AWS key and the execution admission chose for it. */
export interface BedrockOwnKey {
	accessKeyId: string;
	secretAccessKey: string;
	/** Admitted identity in the key's own AWS account and region. */
	execution: ProviderExecutionIdentity;
}

/**
 * Sign a Bedrock request with the organization's own AWS key, against the
 * AWS origin the gateway forwards to, and return the gateway URL in the
 * key's region. AI Gateway sends request-signed credentials instead of the
 * gateway's stored key. Only host and date are signed, so the headers the
 * gateway adds or removes do not break the signature.
 * https://developers.cloudflare.com/ai-gateway/usage/providers/bedrock/
 */
export async function signBedrockOwnKey(input: {
	providerRoot: string;
	/** Path after the region-specific base, e.g. `/model/<id>/converse`. */
	suffix: string;
	messages: boolean;
	body: string;
	contentType: string;
	key: BedrockOwnKey;
}): Promise<{ url: string; headers: Headers }> {
	const execution = input.key.execution;
	const region = bedrockExecutionRegion(execution);
	if (
		execution.provider !== "aws-bedrock" ||
		!region ||
		(execution.apiKind === "bedrock-messages") !== input.messages
	)
		throw new Error("Bedrock key does not match its admitted execution");
	const path = input.messages ? `/anthropic/v1${input.suffix}` : input.suffix;
	const signed = await new AwsV4Signer({
		url: `${execution.providerOrigin}${path}`,
		method: "POST",
		headers: { "content-type": input.contentType },
		body: input.body,
		accessKeyId: input.key.accessKeyId,
		secretAccessKey: input.key.secretAccessKey,
		region,
		service: input.messages ? "bedrock-mantle" : "bedrock",
	}).sign();
	return {
		url: `${input.providerRoot}/${input.messages ? `bedrock-mantle/${region}` : `bedrock-runtime/${region}`}${path}`,
		headers: signed.headers,
	};
}

export function bedrockGatewayModel(
	route: NonNullable<ReturnType<typeof bedrockGatewayRoute>>,
	authorize: (input: {
		execution: ProviderExecutionIdentity;
		body: string;
		signal: AbortSignal | null | undefined;
	}) => Promise<{
		metadata: string;
		signal?: AbortSignal;
		beforeDispatch?: ProviderBeforeDispatch;
		/** Present when the organization's own key pays this call. */
		ownKey?: BedrockOwnKey | null;
		platformExecution?: ProviderExecutionIdentity;
	}>,
) {
	const { messages, baseURL, execution, transport } = route;
	const model = execution.requestModel;
	const expected = messages
		? `${baseURL}/messages`
		: `${baseURL}/model/${encodeURIComponent(model)}/converse`;
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = String(input);
		const body = init?.body;
		if (
			(url !== expected && (messages || url !== `${expected}-stream`)) ||
			init?.method !== "POST" ||
			typeof body !== "string"
		)
			throw new Error("Unexpected Bedrock SDK request");
		const payload = JSON.parse(body);
		if (messages && payload.model !== model)
			throw new Error("Bedrock request does not match its execution model");
		// The published rates cover standard inference and five-minute cache writes.
		if (
			payload.service_tier ||
			payload.serviceTier ||
			/"ttl"\s*:\s*"1h"/.test(body)
		)
			throw new Error("Unsupported Bedrock service tier or cache duration");
		init.signal?.throwIfAborted();
		const admitted = await authorize({ execution, body, signal: init.signal });
		const headers = new Headers(init.headers);
		for (const name of [...headers.keys()]) {
			if (name.startsWith("cf-aig-")) headers.delete(name);
		}
		headers.delete("authorization");
		headers.delete("x-api-key");
		headers.delete("api-key");
		let target = url;
		const selected = admitted.ownKey?.execution ?? admitted.platformExecution;
		if (
			selected &&
			(selected.provider !== "aws-bedrock" ||
				selected.requestModel !== model ||
				selected.gatewayId !== execution.gatewayId ||
				selected.gatewayAccountId !== execution.gatewayAccountId ||
				selected.transportKind !== execution.transportKind ||
				selected.apiKind !== execution.apiKind)
		)
			throw new Error(
				"Bedrock admission does not match the requested model and gateway",
			);
		if (!selected && !route.tedixPaid)
			throw new Error(
				"Amazon Bedrock runs here only on the organization's own key; add one on Settings > Providers",
			);
		if (admitted.ownKey) {
			const own = await signBedrockOwnKey({
				providerRoot: transport.providerRoot,
				suffix: url.slice(baseURL.length),
				messages,
				body,
				contentType: headers.get("content-type") ?? "application/json",
				key: admitted.ownKey,
			});
			target = own.url;
			for (const [name, value] of own.headers) headers.set(name, value);
		} else if (admitted.platformExecution) {
			const region = bedrockExecutionRegion(admitted.platformExecution);
			target = `${transport.providerRoot}/${messages ? `bedrock-mantle/${region}/anthropic/v1` : `bedrock-runtime/${region}`}${url.slice(baseURL.length)}`;
		}
		headers.set("cf-aig-authorization", `Bearer ${transport.authorization}`);
		headers.set("cf-aig-metadata", admitted.metadata);
		headers.set("cf-aig-collect-log", "true");
		assertProviderDispatchReady(admitted.beforeDispatch);
		const signal = admitted.signal ?? init.signal;
		signal?.throwIfAborted();
		return transport.fetch(target, {
			...init,
			headers,
			signal,
			// Workers rejects `redirect: "error"` with a TypeError before dispatch;
			// "manual" returns a redirect as a non-ok response the SDK rejects.
			redirect: "manual",
		});
	};
	const options = { baseURL, apiKey: "gateway-byok", fetch: fetchImpl };
	const languageModel = messages
		? createAnthropic({ ...options, name: "aws-bedrock" })(model)
		: createAmazonBedrock(options)(model);
	return wrapLanguageModel({
		model: languageModel,
		middleware: defaultSettingsMiddleware({
			settings: { maxOutputTokens: 4096 },
		}),
	});
}
