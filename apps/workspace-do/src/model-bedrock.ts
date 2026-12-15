import {
	bedrockExecutionIdentity,
	bedrockExecutionRegion,
} from "@tedix/api-contract/schemas/provider-execution";
import { signBedrockOwnKey } from "@tedix/workers-ai/bedrock";
import { resolveAiGatewayTransport } from "@tedix/workers-ai/gateway-transport";
import type { InferenceAdmissionPort, WorkspaceModelCall } from "./admission";
import {
	chatStreamFromConverse,
	converseRequestFromChat,
} from "./bedrock-chat";
import type { ModelPort } from "./model";
import { createCompletionsModel } from "./model-completions";
import { configured, type WorkspaceModelEnv } from "./model-support";

/** Tedix's AI Gateway route to Bedrock; the organization's key brings its own account and region. */
export function bedrockKeyTransport(env: WorkspaceModelEnv) {
	const gateway = configured(env.AI_GATEWAY_LLM_ID);
	const account = configured(env.AI_GATEWAY_ACCOUNT_ID);
	const transport =
		gateway && account
			? resolveAiGatewayTransport(
					{
						...env,
						AI_GATEWAY_ACCOUNT_ID: account,
						CF_AI_GATEWAY_TOKEN: configured(env.CF_AI_GATEWAY_TOKEN),
					},
					gateway,
					"aws-bedrock",
				)
			: null;
	return transport && { transport, gateway: gateway!, account: account! };
}

/**
 * An Amazon Bedrock model on the organization's own AWS key (Settings >
 * Providers). Admission hands the key out per call and refuses the call when
 * the organization has none; the call goes through Tedix's AI Gateway, whose
 * log prices it, and no credits move. The reply is read whole and rebuilt as
 * the one chunk the chat expects.
 */
export function createBedrockKeyModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	modelId: string,
): ModelPort {
	const route = bedrockKeyTransport(env);
	if (!route)
		throw new Error(
			"Bedrock chat requires Tedix's AI Gateway to be configured",
		);
	if (modelId.startsWith("anthropic."))
		throw new Error(
			"Anthropic models on Bedrock are not available in chat yet",
		);
	const { transport } = route;
	// Admission swaps in the key's own AWS account and region.
	const execution = bedrockExecutionIdentity({
		account: configured(env.AWS_BEDROCK_ACCOUNT_ID) ?? "000000000000",
		region: configured(env.AWS_BEDROCK_REGION) ?? "us-east-1",
		model: modelId,
		gatewayAccountId: route.account,
		gatewayId: route.gateway,
		transportKind: transport.kind,
	});
	return createCompletionsModel({
		call,
		admission,
		id: `aws-bedrock/${modelId}`,
		execution,
		noRetries: true,
		send: async (request, admitted) => {
			const aws = admitted.aws;
			if (!aws || bedrockExecutionRegion(aws.execution) === "")
				throw new Error("Bedrock key does not match its admitted execution");
			const payload = (await request.json()) as Parameters<
				typeof converseRequestFromChat
			>[0];
			const body = JSON.stringify(converseRequestFromChat(payload));
			const signed = await signBedrockOwnKey({
				providerRoot: transport.providerRoot,
				suffix: `/model/${encodeURIComponent(modelId)}/converse`,
				messages: false,
				body,
				contentType: "application/json",
				key: { ...aws.credentials, execution: aws.execution },
			});
			const headers = new Headers(signed.headers);
			headers.set("cf-aig-authorization", `Bearer ${transport.authorization}`);
			headers.set(
				"cf-aig-metadata",
				request.headers.get("cf-aig-metadata") ?? "",
			);
			headers.set("cf-aig-collect-log", "true");
			const response = await transport.fetch(signed.url, {
				method: "POST",
				headers,
				body,
				signal: request.signal,
				redirect: "manual",
			});
			if (!response.ok) return response;
			return chatStreamFromConverse(await response.json(), modelId).response;
		},
		model: {
			id: modelId,
			name: modelId,
			api: "openai-completions",
			provider: "aws-bedrock",
			baseUrl: "https://bedrock.invalid/v1",
			input: ["text"],
			reasoning: false,
			contextWindow: 128_000,
			maxTokens: 4_096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsLongCacheRetention: false,
				supportsUsageInStreaming: true,
				supportsStrictMode: false,
				maxTokensField: "max_tokens",
			},
		},
	});
}
