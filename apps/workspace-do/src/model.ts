/**
 * Hosted chat uses AI Gateway. Local Tedix can also use a model over loopback.
 */
import type {
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
	resolveAiGatewayTransport,
	type AiGatewayTransportEnv,
} from "@tedix/workers-ai/gateway-transport";
import {
	callWorkersAi,
	type WorkersAiTransportRequest,
} from "@tedix/workers-ai/transport";
import {
	tapGatewayUsage,
	type GatewayCallUsage,
} from "@tedix/workers-ai/customer-gateway";
import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	azureExecutionIdentity,
	gatewayExecutionIdentity,
	localModelExecutionIdentity,
	ProviderExecutionIdentitySchema,
	vendorKeyExecutionIdentity,
	type ProviderExecutionIdentity,
	type VendorKeyProvider,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	localModelConfig,
	localModelFetch,
	localModelRef,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
	findCatalogEntry,
	type ModelCatalogEntry,
	offeredInChat,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	organizationModelCatalog,
	servesBackgroundModel,
} from "@tedix/api-contract/utils/runner-providers";
import { repairJsonUnicode } from "@tedix/chat-transport/repair-json-unicode";
import { signBedrockOwnKey } from "@tedix/workers-ai/bedrock";
import {
	bedrockExecutionIdentity,
	bedrockExecutionRegion,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	chatStreamFromConverse,
	converseRequestFromChat,
} from "./bedrock-chat";
import {
	admittedProviderFetch,
	type AdmittedCall,
	type InferenceAdmissionPort,
	type InferenceRefusedError,
	type WorkspaceModelCall,
} from "./admission";

function requestContext(context: Context) {
	const normalized = normalizeContext(context);
	return {
		...normalized,
		messages: normalized.messages.map((message) =>
			message.role === "assistant"
				? {
						...message,
						content: message.content.map((part) =>
							part.type === "toolCall"
								? { ...part, arguments: repairJsonUnicode(part.arguments) }
								: part,
						),
					}
				: message,
		),
	};
}

export interface ModelPort {
	supportsImages?: boolean;
	/** Model id for the prompt-cache key and telemetry. */
	id: string;
	contextWindow: number;
	maxOutputTokens: number;
	responseMetadata?(): { model?: string; usageReported: boolean };
	/**
	 * Why credit admission refused the last stream's model call, in words the
	 * person reads in the chat; null when it was admitted. The provider SDK
	 * replaces a refused fetch with its own connection error, so the loop asks.
	 */
	admissionRefusal?(): string | null;
	stream(
		context: Context,
		options?: { signal?: AbortSignal; maxTokens?: number },
	): AssistantMessageEventStream;
}

export interface AzureGatewayEnv {
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_API_VERSION?: string;
	AZURE_CHAT_DEPLOYMENT?: string;
	AI_GATEWAY_ACCOUNT_ID?: string;
	AI_GATEWAY_LLM_ID?: string;
	CF_AI_GATEWAY_TOKEN?: string;
}

/** Placeholder that an unconfigured local checkout carries. */
const PLACEHOLDER = "configured-via-private-overlay";

export function configured(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed !== PLACEHOLDER ? trimmed : undefined;
}

/**
 * Tedix's AI Gateway route to Azure. An Azure call needs only this: the
 * organization's own key brings its resource, and admission names it.
 */
function azureGatewayRouteConfigured(env: AzureGatewayEnv): boolean {
	return Boolean(
		configured(env.AI_GATEWAY_ACCOUNT_ID) &&
		configured(env.AI_GATEWAY_LLM_ID) &&
		configured(env.CF_AI_GATEWAY_TOKEN),
	);
}

/** Tedix's own Azure resource and deployment, which Tedix-paid calls run on. */
export function azureGatewayConfigured(env: AzureGatewayEnv): boolean {
	return Boolean(
		configured(env.AZURE_OPENAI_RESOURCE) &&
		configured(env.AZURE_CHAT_DEPLOYMENT) &&
		azureGatewayRouteConfigured(env),
	);
}

/** The rate-table identity for a workspace model, matching `providerDeploymentScope`. */
export function turnPricingIdentity(
	env: AzureGatewayEnv,
	modelId: string,
): { provider: string; modelId: string; deploymentScope: string } | null {
	const account = configured(env.AI_GATEWAY_ACCOUNT_ID);
	if (!account) return null;
	if (modelId.startsWith("@cf/"))
		return {
			provider: "workers-ai",
			modelId,
			deploymentScope: JSON.stringify(["workers-ai", account]),
		};
	const resource = configured(env.AZURE_OPENAI_RESOURCE);
	const deployment = azureDeploymentOf(modelId);
	const gateway = configured(env.AI_GATEWAY_LLM_ID);
	if (!resource || !deployment || !gateway) return null;
	return {
		provider: "azure-openai",
		modelId: deployment,
		deploymentScope: JSON.stringify([
			"azure-openai",
			account,
			gateway,
			`https://${resource.toLowerCase()}.openai.azure.com`,
			deployment,
		]),
	};
}

// The lazy providers return the stream synchronously and load the OpenAI SDK
// on the first model call, keeping it out of Worker startup (Cloudflare 10021).
const azureResponses = azureOpenAIResponsesApi();
const completions = openAICompletionsApi();
const anthropicMessages = anthropicMessagesApi();
const openaiResponses = openAIResponsesApi();
const googleGenerativeAI = googleGenerativeAIApi();

const AZURE_PREFIX = "azure-openai/";

/** The Azure deployment a model id names, or undefined for another provider. */
function azureDeploymentOf(modelId: string): string | undefined {
	return modelId.startsWith(AZURE_PREFIX)
		? modelId.slice(AZURE_PREFIX.length) || undefined
		: undefined;
}

export interface WorkspaceModelChoice {
	id: string;
	label: string;
}

export type WorkspaceModelEnv = AzureGatewayEnv &
	AiGatewayTransportEnv &
	LocalModelEnv & {
		DB?: D1Database;
		ENVIRONMENT?: string;
		TEDIX_LOCAL_WORKERS_AI_ROUTE?: string;
		/** The platform's own Bedrock account and region; an own key brings its own. */
		AWS_BEDROCK_ACCOUNT_ID?: string;
		AWS_BEDROCK_REGION?: string;
	};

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
 * without Tedix's Workers AI binding or gateway on this deployment.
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

function workersAiModels(env: WorkspaceModelEnv): string[] {
	const raw = env.AI_GATEWAY_AUTO_ALLOWED_MODELS;
	if (
		!raw ||
		!configured(raw) ||
		(!directWorkersAiConfigured(env) && !workersAiTransport(env))
	)
		return [];
	const ids = raw.split(",").map((id) => id.trim());
	if (
		/[\r\n]/.test(raw) ||
		ids.some(
			(id) => !/^@cf\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(id),
		)
	)
		throw new Error("Invalid Workers AI workspace model allowlist");
	return [...new Set(ids)];
}

/** Models this deployment can execute; labels name only where they run. */
export function configuredWorkspaceModels(
	env: WorkspaceModelEnv,
): WorkspaceModelChoice[] {
	const models: WorkspaceModelChoice[] = [];
	for (const id of localModelConfig(env)?.ids ?? [])
		models.push({ id: localModelRef(id), label: `On this computer: ${id}` });
	if (azureGatewayConfigured(env)) {
		const deployment = configured(env.AZURE_CHAT_DEPLOYMENT)!;
		models.push({
			id: `azure-openai/${deployment}`,
			label: `Azure deployment: ${deployment}`,
		});
	}
	for (const id of workersAiModels(env))
		models.push({ id, label: `Workers AI: ${id}` });
	return models;
}

/**
 * The model of a turn that names none: the first one offered, or for a turn a
 * picked tedi answers the administrator's default for a person's chat, when
 * this deployment offers it. `chatDefaultRef` is a catalog ref.
 */
export function defaultWorkspaceModelId(
	offered: readonly WorkspaceModelChoice[],
	chatDefaultRef: string | undefined,
): string | undefined {
	const preferred = chatDefaultRef
		? offered.find(
				({ id }) =>
					id === chatDefaultRef || `workers-ai/${id}` === chatDefaultRef,
			)
		: undefined;
	return (preferred ?? offered[0])?.id;
}

/** Credits-off chats use the sender's runner only when they picked no model. */
export function usesMemberRunnerForWorkspaceTurn(
	creditsOff: boolean,
	explicitModelPick: boolean,
): boolean {
	return creditsOff && !explicitModelPick;
}

/**
 * What the workspace chat offers: the administrator's published catalog, in
 * its order and with its names, limited to entries this deployment can run.
 * Every Azure entry is offered when the Azure gateway route is configured: an
 * entry names its own deployment, on the organization's own Azure key when it
 * has one and otherwise on Tedix's resource.
 */
export function catalogWorkspaceModels(
	env: WorkspaceModelEnv,
	entries: readonly ModelCatalogEntry[],
): WorkspaceModelChoice[] {
	const runnable = new Set(configuredWorkspaceModels(env).map(({ id }) => id));
	const models: WorkspaceModelChoice[] = [];
	for (const entry of entries) {
		if (!offeredInChat(entry)) continue;
		const id = runnableWorkspaceModelId(env, entry, runnable);
		if (id) models.push({ id, label: entry.label });
	}
	return models;
}

/** The id `createWorkspaceModel` runs a catalog entry by; null when this deployment cannot. */
function runnableWorkspaceModelId(
	env: WorkspaceModelEnv,
	entry: ModelCatalogEntry,
	runnable: ReadonlySet<string>,
): string | null {
	const vendor =
		entry.provider === "anthropic" || entry.provider === "openai"
			? entry.provider
			: entry.provider === "google"
				? "google-ai-studio"
				: null;
	const id =
		entry.provider === "workers-ai"
			? entry.modelId
			: entry.provider === "azure-openai" ||
				  entry.provider === "local-openai" ||
				  entry.provider === "gateway" ||
				  entry.provider === "aws-bedrock" ||
				  vendor
				? entry.ref
				: null;
	if (!id) return null;
	const runs =
		entry.provider === "azure-openai"
			? azureGatewayRouteConfigured(env)
			: vendor
				? Boolean(vendorKeyTransport(env, vendor))
				: entry.provider === "aws-bedrock"
					? Boolean(bedrockKeyTransport(env))
					: entry.provider === "gateway"
						? Boolean(entry.gatewayBaseUrl)
						: runnable.has(id) ||
							(ownKeyWorkersAiEntry(entry) &&
								Boolean(configured(env.AI_GATEWAY_ACCOUNT_ID)));
	return runs ? id : null;
}

/** The model the organization chose for background calls, such as naming a chat. */
export interface BackgroundModelRoute {
	/** Catalog ref of the chosen model. */
	ref: string;
	/** The id `createWorkspaceModel` runs it by. */
	modelId: string;
	gatewayBaseUrl?: string;
	/** The organization's own Workers AI key pays it; see {@link ownKeyWorkersAiEntry}. */
	ownKey?: boolean;
}

/**
 * The organization's background model, never the turn's: the runner policy's
 * `backgroundModelRef`, or the platform's background default when it chose
 * none. Null when that model is not in the organization's catalog, its
 * provider may not serve background calls (Tedix-paid with Tedix credits
 * off, or a vendor without the organization's key), or this deployment
 * cannot run it. A null route skips the call; it never falls back to the
 * turn's model or to another provider. Admission still checks residency and
 * spend on every call.
 */
export function backgroundWorkspaceModel(
	env: WorkspaceModelEnv,
	catalog: ModelCatalogConfig,
	policy: OrganizationRunnerPolicy | undefined,
): BackgroundModelRoute | null {
	const ref =
		policy?.backgroundModelRef ?? catalog.defaults?.kernelRouteModelRef;
	if (!ref) return null;
	const entries = organizationModelCatalog(
		catalog,
		effectiveProviders(policy),
		policy,
	).entries;
	const entry = findCatalogEntry(ref, entries);
	if (!entry || !servesBackgroundModel(policy, entry.provider)) return null;
	const modelId = runnableWorkspaceModelId(
		env,
		entry,
		new Set(configuredWorkspaceModels(env).map(({ id }) => id)),
	);
	if (!modelId) return null;
	return {
		ref,
		modelId,
		...(entry.gatewayBaseUrl ? { gatewayBaseUrl: entry.gatewayBaseUrl } : {}),
		...(ownKeyWorkersAiEntry(entry) ? { ownKey: true } : {}),
	};
}

export function createWorkspaceModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	requestedId?: string,
	supportsImages = false,
	/** The catalog's address for a model on the organization's own gateway. */
	gatewayBaseUrl?: string,
	/** The organization's own Workers AI key pays this model; see {@link ownKeyWorkersAiEntry}. */
	ownKey = false,
): ModelPort {
	if (requestedId?.startsWith("gateway/")) {
		if (!gatewayBaseUrl)
			throw new Error("This model's gateway is not on for the organization");
		return createGatewayModel(call, admission, requestedId, gatewayBaseUrl);
	}
	const choices = configuredWorkspaceModels(env);
	const modelId = requestedId ?? choices[0]?.id;
	const local = localModelConfig(env);
	const localId = local?.ids.find((id) => localModelRef(id) === modelId);
	if (local && localId)
		return createCompletionsModel({
			call,
			admission,
			id: localModelRef(localId),
			execution: localModelExecutionIdentity(local.baseUrl, localId),
			send: (request) => localModelFetch(local.baseUrl, local.apiKey)(request),
			noRetries: true,
			model: {
				id: localId,
				name: localId,
				api: "openai-completions",
				provider: "local-openai",
				baseUrl: local.baseUrl,
				input: ["text"],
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
	// Anthropic, OpenAI and Google (the Gemini API) run only on the
	// organization's own key.
	const vendor = /^(anthropic|openai|google)\/(.+)$/.exec(modelId ?? "");
	if (vendor)
		return createVendorKeyModel(
			env,
			call,
			admission,
			vendor[1] === "google"
				? "google-ai-studio"
				: (vendor[1] as VendorKeyProvider),
			vendor[2]!,
			supportsImages,
		);
	// Amazon Bedrock runs only on the organization's own AWS key.
	if (modelId?.startsWith("aws-bedrock/"))
		return createBedrockKeyModel(
			env,
			call,
			admission,
			modelId.slice("aws-bedrock/".length),
		);
	// A catalog entry's Azure deployment runs on the admitted resource.
	const deployment =
		modelId && azureGatewayRouteConfigured(env)
			? azureDeploymentOf(modelId)
			: undefined;
	const ownKeyWorkersAi = ownKey && Boolean(modelId?.startsWith("@cf/"));
	if (
		!modelId ||
		(!deployment &&
			!ownKeyWorkersAi &&
			!choices.some((model) => model.id === modelId))
	)
		throw new Error(
			requestedId === undefined
				? "No model is configured for workspace chat"
				: "This model is not configured for workspace chat",
		);
	return modelId.startsWith("@cf/")
		? createWorkersAiModel(env, call, admission, modelId, ownKeyWorkersAi)
		: createAzureGatewayModel(env, call, admission, deployment, supportsImages);
}

export function createAzureGatewayModel(
	env: AzureGatewayEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	/** The deployment this call runs on; the configured one when not named. */
	deploymentName?: string,
	supportsImages = false,
): ModelPort {
	// Admission sends the call to the organization's own resource when it has
	// an Azure key; Tedix's resource serves only Tedix-paid calls.
	const resource =
		configured(env.AZURE_OPENAI_RESOURCE) ?? AZURE_ORGANIZATION_KEY_RESOURCE;
	const deployment = deploymentName ?? configured(env.AZURE_CHAT_DEPLOYMENT);
	const account = configured(env.AI_GATEWAY_ACCOUNT_ID);
	const gateway = configured(env.AI_GATEWAY_LLM_ID);
	const token = configured(env.CF_AI_GATEWAY_TOKEN);
	if (!deployment || !account || !gateway || !token) {
		throw new Error(
			"Workspace model is not configured: an Azure deployment, AI_GATEWAY_ACCOUNT_ID, AI_GATEWAY_LLM_ID and CF_AI_GATEWAY_TOKEN are required",
		);
	}
	// https://developers.cloudflare.com/ai-gateway/providers/azureopenai/
	// Lowercase, so the logged path matches the admitted execution's resource.
	const baseUrl = `https://gateway.ai.cloudflare.com/v1/${account}/${gateway}/azure-openai/${resource.toLowerCase()}/openai/v1`;
	const model: Model<"azure-openai-responses"> = {
		id: deployment,
		name: deployment,
		api: "azure-openai-responses",
		provider: "azure-openai-responses",
		baseUrl,
		input: supportsImages ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 16_000,
		headers: {
			"cf-aig-authorization": `Bearer ${token}`,
			// Stored BYOK credentials are authoritative; never fall back to wholesale.
			"cf-aig-no-wholesale": "true",
		},
	};
	let responseMetadata: { model?: string; usageReported: boolean } = {
		usageReported: false,
	};
	let refusal: InferenceRefusedError | null = null;
	return {
		responseMetadata: () => responseMetadata,
		admissionRefusal: () => refusal?.message ?? null,
		id: `azure-openai/${deployment}`,
		supportsImages,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			const imageCount = supportsImages
				? context.messages.reduce(
						(count, message) =>
							count +
							((message.role === "user" || message.role === "toolResult") &&
							Array.isArray(message.content)
								? message.content.filter((part) => part.type === "image").length
								: 0),
						0,
					)
				: 0;
			const streamOptions: SimpleStreamOptions = {
				apiKey: "cloudflare-ai-gateway-byok",
				onProviderStreamEvent: (data) => {
					const event = data as {
						response?: {
							model?: string;
							usage?: { input_tokens?: number; output_tokens?: number };
						};
					};
					if (typeof event.response?.model === "string")
						responseMetadata.model = event.response.model;
					const usage = event.response?.usage;
					if (
						usage &&
						[usage.input_tokens, usage.output_tokens].every(
							(count) =>
								typeof count === "number" &&
								Number.isFinite(count) &&
								count >= 0,
						)
					)
						responseMetadata.usageReported = true;
				},
				fetch: async (input, init) => {
					// The SDK retries a failed fetch; a refusal stands for the stream.
					if (refusal) throw refusal;
					const request = new Request(input, init);
					const url = new URL(request.url);
					// This endpoint uses the GA v1 path, not a dated preview version.
					url.searchParams.delete("api-version");
					// Provider credentials override the Gateway's stored BYOK key.
					request.headers.delete("api-key");
					request.headers.delete("authorization");
					return admittedProviderFetch({
						admission,
						call,
						execution: azureExecutionIdentity({
							url: url.href,
							model: deployment,
							accountId: account,
							gatewayId: gateway,
							transportKind: "https",
						}),
						request: new Request(url, request),
						maxOutputTokens: maxTokens,
						imageCount,
						send: (admitted) => fetch(admitted),
						onRefused: (error) => {
							refusal = error;
						},
					});
				},
				signal: options?.signal,
				maxTokens,
				azureBaseUrl: baseUrl,
				azureDeploymentName: deployment,
				azureApiVersion: configured(env.AZURE_OPENAI_API_VERSION) ?? "v1",
			} as SimpleStreamOptions;
			return azureResponses.streamSimple(
				model,
				requestContext(context),
				streamOptions,
			);
		},
	};
}

/** Tedix's AI Gateway route to Anthropic, OpenAI or the Gemini API, when the gateway is configured. */
function vendorKeyTransport(env: WorkspaceModelEnv, vendor: VendorKeyProvider) {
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
					vendor,
				)
			: null;
	return transport && { transport, gateway: gateway!, account: account! };
}

/**
 * An Anthropic, OpenAI or Gemini model on the organization's own key
 * (Settings > Providers). Admission hands the key out per call and refuses a
 * call when the organization has none, so these models cost Tedix credits
 * nothing.
 */
export function createVendorKeyModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	vendor: VendorKeyProvider,
	modelId: string,
	supportsImages = false,
): ModelPort {
	const route = vendorKeyTransport(env, vendor);
	if (!route)
		throw new Error(
			`${vendor} chat requires Tedix's AI Gateway to be configured`,
		);
	const { transport } = route;
	const execution = vendorKeyExecutionIdentity({
		provider: vendor,
		model: modelId,
		gatewayAccountId: route.account,
		gatewayId: route.gateway,
		transportKind: transport.kind,
	});
	const common = {
		id: modelId,
		name: modelId,
		provider: vendor,
		input: supportsImages ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 16_000,
		headers: { "cf-aig-authorization": `Bearer ${transport.authorization}` },
	} as const;
	const model =
		vendor === "anthropic"
			? ({
					...common,
					api: "anthropic-messages",
					// The gateway's anthropic root is api.anthropic.com.
					baseUrl: transport.providerRoot,
				} as Model<"anthropic-messages">)
			: vendor === "google-ai-studio"
				? ({
						...common,
						api: "google-generative-ai",
						// The gateway's google-ai-studio root is
						// generativelanguage.googleapis.com.
						baseUrl: `${transport.providerRoot}/v1beta`,
					} as Model<"google-generative-ai">)
				: ({
						...common,
						api: "openai-responses",
						// The gateway's openai root is api.openai.com/v1.
						baseUrl: transport.providerRoot,
					} as Model<"openai-responses">);
	const api =
		vendor === "anthropic"
			? anthropicMessages
			: vendor === "google-ai-studio"
				? googleGenerativeAI
				: openaiResponses;
	let responseMetadata: { model?: string; usageReported: boolean } = {
		usageReported: false,
	};
	let refusal: InferenceRefusedError | null = null;
	return {
		// The catalog names Gemini API models `google/<model>`.
		id: `${vendor === "google-ai-studio" ? "google" : vendor}/${modelId}`,
		supportsImages,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		responseMetadata: () => responseMetadata,
		admissionRefusal: () => refusal?.message ?? null,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			return api.streamSimple(
				model as Model<"anthropic-messages">,
				requestContext(context),
				{
					// The organization's key replaces this in the admitted fetch.
					apiKey: "organization-key",
					signal: options?.signal,
					maxTokens,
					onProviderStreamEvent(data) {
						const event = data as {
							message?: { model?: unknown; usage?: unknown };
							response?: { model?: unknown; usage?: unknown };
							usage?: unknown;
							// Gemini stream chunks.
							modelVersion?: unknown;
							usageMetadata?: unknown;
						};
						const source = event.message ?? event.response;
						const answeredBy = source?.model ?? event.modelVersion;
						if (typeof answeredBy === "string")
							responseMetadata.model = answeredBy;
						if (source?.usage || event.usage || event.usageMetadata)
							responseMetadata.usageReported = true;
					},
					async fetch(input, init) {
						// The SDK retries a failed fetch; a refusal stands for the stream.
						if (refusal) throw refusal;
						const request = new Request(input, init);
						request.headers.delete("authorization");
						request.headers.delete("x-api-key");
						request.headers.delete("api-key");
						request.headers.delete("x-goog-api-key");
						request.headers.set("cf-aig-collect-log", "true");
						return admittedProviderFetch({
							admission,
							call,
							execution,
							request,
							maxOutputTokens: maxTokens,
							send: (admitted) => transport.fetch(admitted),
							onRefused: (error) => {
								refusal = error;
							},
						});
					},
				} as SimpleStreamOptions,
			);
		},
	};
}

/** Tedix's AI Gateway route to Bedrock; the organization's key brings its own account and region. */
function bedrockKeyTransport(env: WorkspaceModelEnv) {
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

/**
 * Workers AI chat models take `content` as a string: gpt-oss answers
 * `400 Bad input` for a list of text parts or a null assistant content.
 * https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/
 */
async function withStringContent(request: Request): Promise<Request> {
	const body = (await request.json()) as {
		messages?: Array<{ content?: unknown }>;
	};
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

function createWorkersAiModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	modelId: string,
	ownKey = false,
): ModelPort {
	const transport = workersAiTransport(env);
	const direct = !transport && directWorkersAiConfigured(env);
	// An own key needs no Tedix route, only the account that names the call.
	if (
		!transport &&
		!direct &&
		!(ownKey && configured(env.AI_GATEWAY_ACCOUNT_ID))
	)
		throw new Error("Workers AI transport is not configured");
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
		gatewayAccountId: configured(env.AI_GATEWAY_ACCOUNT_ID) ?? null,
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

/**
 * A model on the organization's own gateway (Settings > Providers > Your
 * gateway): OpenAI Chat Completions sent straight to the gateway with the key
 * admission hands out per call, so the gateway's own logs show the call. Its
 * usage is recorded against the gateway's spend limit; no credits move.
 */
function createGatewayModel(
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	ref: string,
	baseUrl: string,
): ModelPort {
	const base = baseUrl.replace(/\/+$/, "");
	const blocked = modelRouteTargetBlockReason(`${base}/chat/completions`);
	if (blocked) throw new Error(blocked);
	// `gateway/<name>/<the gateway's model id>`
	const model = ref.split("/").slice(2).join("/");
	const execution = gatewayExecutionIdentity({ ref, baseUrl: base, model });
	return createCompletionsModel({
		call,
		admission,
		id: ref,
		execution,
		send: async (request, admitted) => {
			const started = Date.now();
			const response = await fetch(request);
			const record = (usage: GatewayCallUsage | null, success: boolean) =>
				void admission
					.recordGatewayUsage({
						organizationId: call.organizationId,
						executionId: admitted.executionId,
						usage,
						success,
						occurredAt: new Date(started).toISOString(),
						callDurationMs: Date.now() - started,
					})
					.catch(() => {
						// The reply stands; the spend view misses this call.
					});
			if (!response.ok) {
				record(null, false);
				return response;
			}
			return tapGatewayUsage(response, (usage) => record(usage, true));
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

function createCompletionsModel({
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
	return {
		id,
		contextWindow: model.contextWindow,
		maxOutputTokens: model.maxTokens,
		responseMetadata: () => responseMetadata,
		admissionRefusal: () => refusal?.message ?? null,
		stream(context, options) {
			responseMetadata = { usageReported: false };
			refusal = null;
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			return completions.streamSimple(model, requestContext(context), {
				// The transport supplies credentials, if needed.
				apiKey: "transport-managed",
				maxRetries: noRetries ? 0 : undefined,
				signal: options?.signal,
				maxTokens,
				onProviderStreamEvent(data) {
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
					const request = await withStringContent(new Request(input, init));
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
