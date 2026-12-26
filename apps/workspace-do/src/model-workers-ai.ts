import type { Model } from "@earendil-works/pi-ai";
import type { ModelCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import {
	ProviderExecutionIdentitySchema,
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
} from "@tedix/api-contract/schemas/provider-execution";
import { resolveAiGatewayTransport } from "@tedix/workers-ai/gateway-transport";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import type { WorkersAiTransportRequest } from "@tedix/workers-ai/transport-types";
import type { InferenceAdmissionPort, WorkspaceModelCall } from "./admission";
import type { ModelPort } from "./model";
import { createCompletionsModel } from "./model-completions";
import { configured, type WorkspaceModelEnv } from "./model-support";

function directWorkersAiConfigured(env: WorkspaceModelEnv): boolean {
	return (
		env.ENVIRONMENT === "development" &&
		env.TEDIX_LOCAL_WORKERS_AI_ROUTE === "direct" &&
		!!env.AI &&
		!!configured(env.AI_GATEWAY_ACCOUNT_ID) &&
		!configured(env.AI_GATEWAY_LLM_ID)
	);
}

function workersAiTransport(env: WorkspaceModelEnv) {
	const gateway = configured(env.AI_GATEWAY_LLM_ID);
	return gateway
		? resolveAiGatewayTransport(
				{
					...env,
					AI_GATEWAY_ACCOUNT_ID: configured(env.AI_GATEWAY_ACCOUNT_ID),
					CF_AI_GATEWAY_TOKEN: configured(env.CF_AI_GATEWAY_TOKEN),
				},
				gateway,
				"workers-ai",
			)
		: null;
}

/**
 * A Workers AI model the organization's own key pays (Settings > Providers).
 * Admission moves its calls to the key's Cloudflare account, so it runs
 * without Tedix's Workers AI binding, gateway or account on this deployment.
 */
export function ownKeyWorkersAiEntry(
	entry: Pick<ModelCatalogEntry, "provider" | "modelId" | "payer"> | undefined,
): boolean {
	return (
		entry?.provider === "workers-ai" &&
		entry.payer === "tenant" &&
		entry.modelId.startsWith("@cf/")
	);
}

export function workersAiModels(env: WorkspaceModelEnv): string[] {
	const raw = env.AI_GATEWAY_AUTO_ALLOWED_MODELS;
	if (
		!raw ||
		!configured(raw) ||
		(!directWorkersAiConfigured(env) && !workersAiTransport(env))
	)
		return [];
	const ids = raw
		.split(",")
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
	if (
		/[\r\n]/.test(raw) ||
		ids.some(
			(id) => !/^@cf\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(id),
		)
	)
		throw new Error("Invalid Workers AI workspace model allowlist");
	return [...new Set(ids)];
}

// Adapt the binding's buffered result to the workspace model port's stream.
async function directWorkersAiResponse(
	env: WorkspaceModelEnv,
	model: string,
	request: Request,
): Promise<Response> {
	const input = (await request.json()) as WorkersAiTransportRequest & {
		max_completion_tokens?: number;
	};
	const result = await callWorkersAi(
		{
			env,
			// admittedProviderFetch already authorized this exact request.
			authorize: async () => ({}),
		},
		model,
		{
			...input,
			max_tokens: input.max_tokens ?? input.max_completion_tokens,
			signal: request.signal,
		},
	);
	const toolCalls = result.toolCalls.map((tool, index) => ({
		index,
		id: `call_${crypto.randomUUID().replaceAll("-", "")}`,
		type: "function",
		function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
	}));
	const chunk = {
		id: crypto.randomUUID(),
		model,
		choices: [
			{
				index: 0,
				delta: {
					role: "assistant",
					content: result.text,
					reasoning_content: result.reasoning,
					tool_calls: toolCalls,
				},
				finish_reason: toolCalls.length ? "tool_calls" : "stop",
			},
		],
		usage: {
			prompt_tokens: result.usage.promptTokens,
			completion_tokens: result.usage.completionTokens,
		},
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

export function createWorkersAiModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	modelId: string,
	ownKey = false,
): ModelPort {
	const transport = workersAiTransport(env);
	const direct = !transport && directWorkersAiConfigured(env);
	if (!transport && !direct && !ownKey)
		throw Object.assign(new Error("Workers AI transport is not configured"), {
			code: "model_unavailable",
		});
	// Admission sends an own-key call itself; this sends the rest.
	const send = transport
		? (request: Request) => transport.fetch(request)
		: direct
			? (request: Request) => directWorkersAiResponse(env, modelId, request)
			: async (): Promise<Response> => {
					throw new Error(
						"Workers AI runs here only on the organization's own key, and admission did not hand one out",
					);
				};
	const noRetries =
		env.ENVIRONMENT === "development" && !!env.TEDIX_LOCAL_WORKERS_AI_ROUTE;
	const execution = ProviderExecutionIdentitySchema.parse({
		provider: "workers-ai",
		requestModel: modelId,
		// Without Tedix's account, an own-key call names a placeholder that
		// admission replaces with the key's account, or refuses.
		gatewayAccountId:
			configured(env.AI_GATEWAY_ACCOUNT_ID) ??
			(ownKey ? WORKERS_AI_ORGANIZATION_KEY_ACCOUNT : null),
		gatewayId: configured(env.AI_GATEWAY_LLM_ID) ?? null,
		transportKind: transport
			? transport.kind === "binding"
				? "gateway-binding"
				: "gateway-https"
			: "workers-ai-binding",
		apiKind: "workers-ai-chat",
		providerResource: null,
		providerOrigin: null,
		deployment: null,
	});
	const model: Model<"openai-completions"> = {
		id: modelId,
		name: modelId,
		api: "openai-completions",
		provider: "cloudflare-workers-ai",
		baseUrl: `${transport?.providerRoot ?? "https://workers-binding.ai"}/v1`,
		input: ["text"],
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 16_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsLongCacheRetention: false,
		},
		headers: transport
			? {
					"cf-aig-authorization": `Bearer ${transport.authorization}`,
					"cf-aig-no-wholesale": "true",
				}
			: undefined,
	};
	return createCompletionsModel({
		call,
		admission,
		id: modelId,
		execution,
		send,
		noRetries,
		model,
	});
}
