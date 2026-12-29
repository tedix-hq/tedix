import {
	bedrockAdmissionRoute,
	bedrockConverseUsage,
	signBedrockOwnKey,
} from "@tedix/workers-ai/bedrock";
import type { InferenceAdmissionPort, WorkspaceModelCall } from "./admission";
import {
	chatStreamFromConverse,
	converseRequestFromChat,
} from "./bedrock-chat";
import type { ModelPort } from "./model";
import { createCompletionsModel } from "./model-completions";
import type { WorkspaceModelEnv } from "./model-support";

/** Run Converse on the organization's admitted AWS key. */
export function createBedrockKeyModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	modelId: string,
): ModelPort {
	if (modelId.startsWith("anthropic."))
		throw Object.assign(
			new Error("Anthropic models on Bedrock are not available in chat yet"),
			{ code: "model_unavailable" },
		);
	const { execution, transport } = bedrockAdmissionRoute(env, modelId);
	return createCompletionsModel({
		call,
		admission,
		id: `aws-bedrock/${modelId}`,
		execution,
		noRetries: true,
		send: async (request, admitted) => {
			const aws = admitted.aws;
			if (
				!aws ||
				aws.execution.requestModel !== modelId ||
				aws.execution.transportKind !== execution.transportKind ||
				aws.execution.gatewayAccountId !== execution.gatewayAccountId ||
				aws.execution.gatewayId !== execution.gatewayId
			)
				throw new Error("Bedrock key does not match its admitted execution");
			const payload = (await request.json()) as Parameters<
				typeof converseRequestFromChat
			>[0];
			const body = JSON.stringify(converseRequestFromChat(payload, modelId));
			const signed = await signBedrockOwnKey({
				providerRoot: transport?.providerRoot,
				suffix: `/model/${encodeURIComponent(modelId)}/converse`,
				messages: false,
				body,
				contentType: "application/json",
				key: { ...aws.credentials, execution: aws.execution },
			});
			const headers = new Headers(signed.headers);
			if (transport) {
				headers.set(
					"cf-aig-authorization",
					`Bearer ${transport.authorization}`,
				);
				headers.set(
					"cf-aig-metadata",
					request.headers.get("cf-aig-metadata") ?? "",
				);
				headers.set("cf-aig-collect-log", "true");
			}
			const startedAt = Date.now();
			const response = await (transport?.fetch ?? fetch)(signed.url, {
				method: "POST",
				headers,
				body,
				signal: request.signal,
				redirect: "manual",
			});
			const reply = response.ok
				? ((await response.json()) as Parameters<
						typeof chatStreamFromConverse
					>[0])
				: null;
			if (!transport) {
				await admission
					.recordGatewayUsage({
						organizationId: call.organizationId,
						executionId: admitted.executionId,
						usage: reply ? bedrockConverseUsage(reply) : null,
						success: response.ok,
						occurredAt: new Date(startedAt).toISOString(),
						callDurationMs: Date.now() - startedAt,
					})
					.catch((error) => {
						console.error("[workspace-chat] Bedrock usage not recorded", {
							executionId: admitted.executionId,
							error: error instanceof Error ? error.name : "unknown",
						});
					});
			}
			return reply ? chatStreamFromConverse(reply, modelId).response : response;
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
