import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import {
	bedrockExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	assertProviderDispatchReady,
	resolveBedrockGateway,
	type BedrockEnv,
	type ProviderBeforeDispatch,
} from "./gateway-transport";

export function bedrockGatewayRoute(env: BedrockEnv, model: string) {
	const gateway = resolveBedrockGateway(env);
	if (!gateway) return null;
	const { transport, region, ...identity } = gateway;
	const execution = bedrockExecutionIdentity({
		...identity,
		region,
		model,
		transportKind: transport.kind,
	});
	const messages = execution.apiKind === "bedrock-messages";
	const baseURL = `${transport.providerRoot}/${messages ? `bedrock-mantle/${region}/anthropic/v1` : `bedrock-runtime/${region}`}`;
	return { transport, execution, messages, baseURL };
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
