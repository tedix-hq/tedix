import { capOutputTokens } from "@tedix/api-contract/utils/output-token-limit";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import {
	defaultSettingsMiddleware,
	wrapLanguageModel,
	type LanguageModelMiddleware,
} from "ai";
import { AwsV4Signer } from "aws4fetch";
import { bedrockExecutionRegion } from "@tedix/api-contract/schemas/bedrock-normalization";
import {
	bedrockExecutionIdentity,
	ProviderExecutionIdentitySchema,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	assertProviderDispatchReady,
	resolveAiGatewayTransport,
	resolveBedrockGateway,
	type BedrockEnv,
	type ProviderBeforeDispatch,
} from "./gateway-transport";
import type { GatewayCallUsage } from "./customer-gateway";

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
	const placeholder = "configured-via-private-overlay";
	if (
		!gatewayId ||
		gatewayId === placeholder ||
		!gatewayAccountId ||
		gatewayAccountId === placeholder
	)
		return null;
	const transport = resolveAiGatewayTransport(
		{
			AI: env.AI,
			AI_GATEWAY_ACCOUNT_ID: gatewayAccountId,
			AI_GATEWAY_BINDING_PROVIDERS: env.AI_GATEWAY_BINDING_PROVIDERS,
			CF_AI_GATEWAY_TOKEN:
				env.CF_AI_GATEWAY_TOKEN?.trim() === placeholder
					? undefined
					: env.CF_AI_GATEWAY_TOKEN,
		},
		gatewayId,
		"aws-bedrock",
	);
	if (!transport) return null;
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

/** The SDK builds the request locally; only the admitted AWS origin is sent to. */
export function bedrockAdmissionRoute(env: BedrockEnv, model: string) {
	const gateway = bedrockGatewayRoute(env, model, "admission");
	if (gateway) return gateway;
	const execution = bedrockExecutionIdentity({
		account: "000000000000",
		region: "us-east-1",
		model,
		transportKind: "direct",
	});
	const messages = execution.apiKind === "bedrock-messages";
	return {
		execution,
		messages,
		transport: null,
		baseURL: "https://bedrock.invalid",
		tedixPaid: false,
	};
}

type RecordBedrockUsage = (
	usage: GatewayCallUsage | null,
	success: boolean,
	startedAt: number,
) => Promise<void>;

/** Converse reports cache reads and writes separately from uncached input. */
export function bedrockConverseUsage(reply: {
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cacheReadInputTokens?: number;
		cacheWriteInputTokens?: number;
	};
}): GatewayCallUsage | null {
	const usage = reply.usage;
	if (usage?.inputTokens == null || usage.outputTokens == null) return null;
	const cacheReadTokens = usage.cacheReadInputTokens ?? 0;
	const cacheWriteTokens = usage.cacheWriteInputTokens ?? 0;
	return {
		inputTokens: usage.inputTokens + cacheReadTokens + cacheWriteTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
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
 * Sign for the admitted AWS origin. When using AI Gateway, send the same
 * signature through its regional proxy path.
 * https://developers.cloudflare.com/ai-gateway/usage/providers/bedrock/
 */
export async function signBedrockOwnKey(input: {
	providerRoot?: string;
	/** Path after the region-specific base, e.g. `/model/<id>/converse`. */
	suffix: string;
	messages: boolean;
	body: string;
	contentType: string;
	key: BedrockOwnKey;
}): Promise<{ url: string; headers: Headers }> {
	const execution = ProviderExecutionIdentitySchema.parse(input.key.execution);
	const region = bedrockExecutionRegion(execution);
	if (
		execution.provider !== "aws-bedrock" ||
		(execution.transportKind === "direct-https") !== !input.providerRoot ||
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
		url: input.providerRoot
			? `${input.providerRoot}/${input.messages ? `bedrock-mantle/${region}` : `bedrock-runtime/${region}`}${path}`
			: String(signed.url),
		headers: signed.headers,
	};
}

export function bedrockGatewayModel(
	route: ReturnType<typeof bedrockAdmissionRoute>,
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
		record?: RecordBedrockUsage;
		/** The credits held pay for no more output than this. */
		maxOutputTokens?: number;
	}>,
) {
	const { messages, baseURL, execution, transport } = route;
	const model = execution.requestModel;
	const expected = messages
		? `${baseURL}/messages`
		: `${baseURL}/model/${encodeURIComponent(model)}/converse`;
	type OnDispatch = (record: RecordBedrockUsage, startedAt: number) => void;
	const dispatch = async (
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
		onDispatch?: OnDispatch,
	) => {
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
		const admitted = await authorize({
			execution,
			body,
			signal: init.signal,
		});
		const sent =
			admitted.maxOutputTokens === undefined
				? body
				: capOutputTokens(body, admitted.maxOutputTokens);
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
		if (transport ? !selected && !route.tedixPaid : !admitted.ownKey)
			throw new Error(
				"Amazon Bedrock runs here only on the organization's own key; add one on Settings > Providers",
			);
		if (admitted.ownKey) {
			const own = await signBedrockOwnKey({
				providerRoot: transport?.providerRoot,
				suffix: url.slice(baseURL.length),
				messages,
				body: sent,
				contentType: headers.get("content-type") ?? "application/json",
				key: admitted.ownKey,
			});
			target = own.url;
			for (const [name, value] of own.headers) headers.set(name, value);
		} else if (transport && admitted.platformExecution) {
			const region = bedrockExecutionRegion(admitted.platformExecution);
			target = `${transport.providerRoot}/${messages ? `bedrock-mantle/${region}/anthropic/v1` : `bedrock-runtime/${region}`}${url.slice(baseURL.length)}`;
		}
		if (transport) {
			headers.set("cf-aig-authorization", `Bearer ${transport.authorization}`);
			headers.set("cf-aig-metadata", admitted.metadata);
			headers.set("cf-aig-collect-log", "true");
		}
		assertProviderDispatchReady(admitted.beforeDispatch);
		const signal = admitted.signal ?? init.signal;
		signal?.throwIfAborted();
		if (!transport && admitted.record)
			onDispatch?.(admitted.record, Date.now());
		return (transport?.fetch ?? fetch)(target, {
			...init,
			body: sent,
			headers,
			signal,
			// Workers rejects `redirect: "error"` with a TypeError before dispatch;
			// "manual" returns a redirect as a non-ok response the SDK rejects.
			redirect: "manual",
		});
	};
	const sdkModel = (onDispatch?: OnDispatch) => {
		const fetchImpl: typeof fetch = (input, init) =>
			dispatch(input, init, onDispatch);
		const options = { baseURL, apiKey: "gateway-byok", fetch: fetchImpl };
		return messages
			? createAnthropic({ ...options, name: "aws-bedrock" })(model)
			: createAmazonBedrock(options)(model);
	};

	// Keep the receipt local to one SDK call, including concurrent streams.
	const observedCall = () => {
		let report:
			| ((usage: GatewayCallUsage | null, success: boolean) => Promise<void>)
			| undefined;
		const sdk = sdkModel((record, startedAt) => {
			report = (usage, success) => record(usage, success, startedAt);
		});
		return {
			sdk,
			async finish(
				usage: Awaited<ReturnType<typeof sdk.doGenerate>>["usage"] | null,
				success: boolean,
			) {
				const record = report;
				report = undefined;
				await record?.(
					usage
						? {
								inputTokens: usage.inputTokens.total ?? null,
								outputTokens: usage.outputTokens.total ?? null,
								cacheReadTokens: usage.inputTokens.cacheRead ?? 0,
								cacheWriteTokens: usage.inputTokens.cacheWrite ?? 0,
							}
						: null,
					success,
				);
			},
		};
	};
	const usageMiddleware: LanguageModelMiddleware = {
		specificationVersion: "v4",
		wrapGenerate: async ({ params }) => {
			const call = observedCall();
			try {
				const result = await call.sdk.doGenerate(params);
				await call.finish(result.usage, true);
				return result;
			} catch (error) {
				await call.finish(null, false);
				throw error;
			}
		},
		wrapStream: async ({ params }) => {
			const call = observedCall();
			try {
				const result = await call.sdk.doStream(params);
				return {
					...result,
					stream: result.stream.pipeThrough(
						new TransformStream({
							async transform(part, controller) {
								if (part.type === "finish")
									await call.finish(
										part.usage,
										part.finishReason.unified !== "error",
									);
								controller.enqueue(part);
							},
							flush: () => call.finish(null, false),
						}),
					),
				};
			} catch (error) {
				await call.finish(null, false);
				throw error;
			}
		},
	};
	const defaults = defaultSettingsMiddleware({
		settings: { maxOutputTokens: 4096 },
	});
	return wrapLanguageModel({
		model: sdkModel(),
		middleware: transport ? defaults : [defaults, usageMiddleware],
	});
}
