import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
	type localModelConfig,
	isLocalModelFailedText,
	type LocalModelFailure,
	localModelFailedText,
	localModelFetch,
	localModelRef,
	localModelRefusal,
} from "@tedix/api-contract/schemas/local-model";
import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import {
	gatewayExecutionIdentity,
	localModelExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { trimTrailingSlashes } from "@tedix/api-contract/utils/gateway-endpoint";
import {
	tapGatewayUsage,
	type GatewayCallUsage,
} from "@tedix/workers-ai/customer-gateway";
import {
	readGeminiToolSignatures,
	signGeminiToolCalls,
} from "@tedix/workers-ai/gemini-tool-signatures";
import {
	admittedProviderFetch,
	type AdmittedCall,
	type InferenceAdmissionPort,
	type InferenceRefusedError,
	type WorkspaceModelCall,
} from "./admission";
import type { ModelPort } from "./model";
import { requestContext } from "./model-support";

const completions = openAICompletionsApi();

export function createLocalModel(
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	local: NonNullable<ReturnType<typeof localModelConfig>>,
	localId: string,
	supportsImages: boolean,
): ModelPort {
	// The SDK keeps neither the server's reason nor whether it was reached.
	let failure: LocalModelFailure | null = null;
	const model = createCompletionsModel({
		call,
		admission,
		id: localModelRef(localId),
		execution: localModelExecutionIdentity(local.baseUrl, localId),
		async send(request) {
			failure = { kind: "unreachable" };
			try {
				const response = await localModelFetch(
					local.baseUrl,
					local.apiKey,
				)(request);
				failure = response.ok
					? { kind: "cut_off" }
					: await localModelRefusal(response.clone());
				return response;
			} catch (error) {
				if (error instanceof Error && isLocalModelFailedText(error.message))
					failure = { kind: "slow" };
				throw error;
			}
		},
		noRetries: true,
		model: {
			id: localId,
			name: localId,
			api: "openai-completions",
			provider: "local-openai",
			baseUrl: local.baseUrl,
			input: supportsImages ? ["text", "image"] : ["text"],
			reasoning: false,
			contextWindow: 32_768,
			maxTokens: 8_192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsLongCacheRetention: false,
				supportsUsageInStreaming: false,
				supportsStrictMode: false,
				maxTokensField: "max_tokens",
			},
		},
	});
	return {
		...model,
		supportsImages,
		ownProviderFailed: () => failure && localModelFailedText(failure),
	};
}

/**
 * A model on the organization's own gateway (Settings > Providers > Your
 * gateway): OpenAI Chat Completions sent straight to the gateway with the key
 * admission hands out per call, so the gateway's own logs show the call. Its
 * usage is recorded against the gateway's spend limit; no credits move.
 */
export function createGatewayModel(
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	ref: string,
	baseUrl: string,
): ModelPort {
	const base = trimTrailingSlashes(baseUrl);
	const blocked = modelRouteTargetBlockReason(`${base}/chat/completions`);
	if (blocked)
		throw Object.assign(new Error(blocked), { code: "model_unavailable" });
	// `gateway/<name>/<the gateway's model id>`
	const model = ref.split("/").slice(2).join("/");
	const execution = gatewayExecutionIdentity({ ref, baseUrl: base, model });
	return createCompletionsModel({
		call,
		admission,
		id: ref,
		execution,
		send: async (request, admitted) => {
			request.signal.throwIfAborted();
			const started = Date.now();
			const executionId = admitted.executionId;
			const record = (usage: GatewayCallUsage | null) =>
				admission
					.recordGatewayUsage({
						organizationId: call.organizationId,
						executionId,
						usage,
						success: usage !== null,
						occurredAt: new Date(started).toISOString(),
						callDurationMs: Date.now() - started,
					})
					.catch((error) => {
						console.warn("[workspace chat] gateway usage not recorded", {
							executionId,
							exception: error instanceof Error ? error.name : "unknown",
						});
					});
			let response: Response;
			try {
				response = await fetch(request);
			} catch (error) {
				await record(null);
				throw error;
			}
			if (!response.ok) {
				await record(null);
				return response;
			}
			return tapGatewayUsage(response, (usage, end) => {
				// A successful HTTP header can arrive before any usage. Both
				// final counters can arrive before the gateway closes its stream.
				const finalUsage =
					usage?.inputTokens != null && usage.outputTokens != null
						? usage
						: null;
				console.info("[workspace chat] gateway stream ended", {
					executionId,
					turnId: call.turnId,
					end,
					usageReported: finalUsage !== null,
				});
				return record(finalUsage);
			});
		},
		noRetries: false,
		model: {
			id: model,
			name: model,
			api: "openai-completions",
			provider: "gateway",
			baseUrl: base,
			input: ["text"],
			reasoning: false,
			contextWindow: 128_000,
			maxTokens: 8_192,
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

/**
 * Workers AI chat models take `content` as a string: gpt-oss answers
 * `400 Bad input` for a list of text parts or a null assistant content.
 * https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/
 */
async function withStringContent(
	request: Request,
	modelId: string,
	toolSignatures: ReadonlyMap<string, string>,
): Promise<Request> {
	const body = (await request.json()) as {
		messages?: Array<{ content?: unknown }>;
	};
	signGeminiToolCalls(body, modelId, toolSignatures);
	for (const message of body.messages ?? []) {
		const { content } = message;
		if (content === null || content === undefined) message.content = "";
		else if (
			Array.isArray(content) &&
			content.every((part) => part?.type === "text")
		)
			message.content = content.map((part) => part.text).join("\n");
	}
	return new Request(request, { body: JSON.stringify(body) });
}

export function createCompletionsModel({
	call,
	admission,
	id,
	execution,
	send,
	noRetries,
	model,
}: {
	call: WorkspaceModelCall;
	admission: InferenceAdmissionPort;
	id: string;
	execution: ProviderExecutionIdentity;
	send: (request: Request, admitted: AdmittedCall) => Promise<Response>;
	noRetries: boolean;
	model: Model<"openai-completions">;
}): ModelPort {
	let responseMetadata: { model?: string; usageReported: boolean } = {
		usageReported: false,
	};
	let refusal: InferenceRefusedError | null = null;
	// pi-ai drops Gemini's tool call signatures. A turn keeps one port, so its
	// later calls can return them.
	const toolSignatures = new Map<string, string>();
	return {
		id,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		responseMetadata: () => responseMetadata,
		admissionRefusal: () => refusal?.message ?? null,
		admissionRefusalCode: () => refusal?.code ?? null,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			return completions.streamSimple(model, requestContext(context), {
				// The transport supplies credentials, if needed.
				apiKey: "transport-managed",
				maxRetries: noRetries ? 0 : undefined,
				// These routes speak OpenAI-compatible chat, including the
				// request Bedrock translates into Converse.
				onPayload: options?.reasoningEffort
					? (payload) => ({
							...(payload as object),
							reasoning_effort: options.reasoningEffort,
						})
					: undefined,
				signal: options?.signal,
				maxTokens,
				onProviderStreamEvent(data) {
					readGeminiToolSignatures(data, toolSignatures);
					const event = data as {
						model?: unknown;
						usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
						choices?: Array<{
							usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
						}>;
					};
					if (typeof event.model === "string")
						responseMetadata.model = event.model;
					for (const usage of [
						event.usage,
						...(event.choices ?? []).map((choice) => choice.usage),
					]) {
						if (
							usage &&
							[usage.prompt_tokens, usage.completion_tokens].every(
								(count) =>
									typeof count === "number" &&
									Number.isFinite(count) &&
									count >= 0,
							)
						)
							responseMetadata.usageReported = true;
					}
				},
				async fetch(input, init) {
					// The SDK retries a failed fetch; a refusal stands for the stream.
					if (refusal) throw refusal;
					const request = await withStringContent(
						new Request(input, init),
						model.id,
						toolSignatures,
					);
					request.headers.delete("authorization");
					request.headers.delete("api-key");
					request.headers.delete("x-api-key");
					return admittedProviderFetch({
						admission,
						call,
						execution,
						request,
						maxOutputTokens: maxTokens,
						send,
						onRefused: (error) => {
							refusal = error;
						},
					});
				},
			});
		},
	};
}
