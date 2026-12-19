import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import { requestInferenceOriginGuard } from "./runtime-inference-origin";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	azureDirectExecutionIdentity,
	azureExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
/**
 * Azure OpenAI LLM client wrapper for the isolate tedi runtime.
 *
 * Matches the deployments/api-version/auth header used by the observer path.
 * Chat path streams SSE deltas; observer path is a single non-streaming
 * JSON-mode call (handled in do.ts directly).
 *
 * Endpoint shape:
 *   `${baseUrl}/openai/deployments/${deployment}/chat/completions?api-version=...`
 * where baseUrl = AZURE_OPENAI_BASE_URL || `https://${RESOURCE}.openai.azure.com`.
 * Without either, a call names AZURE_ORGANIZATION_KEY_RESOURCE and runs only
 * on the organization's own Azure key, whose resource admission supplies.
 *
 * NOTE: AZURE_OPENAI_BASE_URL is expected to be the RESOURCE ROOT (no
 * `/openai/v1` suffix), matching the observer contract.
 */

import {
	type AiGatewayTransport,
	type BedrockEnv,
	type ProviderBeforeDispatch,
	resolveAiGatewayTransport,
} from "@tedix/workers-ai/gateway-transport";
import { readTextPrefix } from "@tedix/worker-kit/capped-body";
import {
	assertAiRequestSize,
	resolveAiRequestTimeoutMs,
} from "./ai-request-guard";
import {
	authorizeInferenceEntitlement,
	type AuthorizedInferenceRequest,
} from "./billing-reservation-client";
import { recordProviderKeyUsage } from "./billing-usage-client";
import {
	fetchDirectAzure,
	isDirectAzure,
} from "@tedix/workers-ai/azure-direct";
import {
	applyAiGatewayCustomCost,
	regionalAzureGatewayUrl,
} from "@tedix/workers-ai/gateway-transport";

export interface ChatToolSpec {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface AzureChatEnv extends BedrockEnv {
	SECRETS_MASTER_KEY?: string;
	API_SERVICE?: Fetcher;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_BASE_URL?: string;
	AZURE_OPENAI_API_VERSION: string;
	AZURE_CHAT_DEPLOYMENT: string;
	/**
	 * AI Gateway attribution/observability. When both are set (they are, in every
	 * isolate env block) the chat fetches route through
	 * the gateway's `azure-openai` provider path instead of the Azure
	 * resource root, so platform chat spend is attributable via
	 * `cf-aig-metadata`. Tenant Azure calls use the endpoint and key returned by
	 * Providers admission and report usage directly.
	 */
	AI_GATEWAY_ACCOUNT_ID?: string;
	/** Shared Gateway for chat, cognition, and voice. */
	AI_GATEWAY_LLM_ID?: string;
	/**
	 * Authenticated-gateway token. When set, sent as `cf-aig-authorization:
	 * Bearer <token>` so an authenticated AI Gateway accepts the request. A CF
	 * API token with "AI Gateway Run". Required for Azure over the HTTPS gateway.
	 */
	CF_AI_GATEWAY_TOKEN?: string;
	/**
	 * Workers AI binding. Also the AI Gateway transport for every provider listed
	 * in `AI_GATEWAY_BINDING_PROVIDERS` — see `@tedix/workers-ai/gateway-transport`.
	 */
	AI?: Ai;
	/**
	 * Comma-separated allowlist of AI Gateway provider segments served by an
	 * in-account gateway, which therefore ride the Workers AI binding instead of
	 * public HTTPS. Listing `azure-openai` routes isolate chat over the binding.
	 */
	AI_GATEWAY_BINDING_PROVIDERS?: string;
	/** Default model id for an explicit Workers AI selection. */
	TEDI_WORKERS_AI_MODEL?: string;
	/**
	 * Legacy default for organizations with no judge policy. The model must
	 * still be in the organization's Providers catalog and pass admission.
	 */
	TEDI_JUDGE_MODEL_REF?: string;
	/**
	 * Workers AI BYOK token for the HTTPS gateway transport. The in-account
	 * binding transport authenticates without this token; transport selection
	 * belongs to `@tedix/workers-ai/transport`.
	 */
	CF_WORKERS_AI_TOKEN?: string;
	/** Maximum serialized Azure chat request body. Cost circuit breaker; defaults
	 * to 750KB when unset or invalid. */
	TEDI_MAX_AI_REQUEST_BYTES?: string;
	/** Per-request AI Gateway timeout. Each model round gets this independent
	 * ceiling so one hung upstream stream cannot consume the entire durable
	 * workflow wall clock. */
	TEDI_AI_REQUEST_TIMEOUT_MS?: string;
}

/**
 * Per-request attribution forwarded to AI Gateway as `cf-aig-metadata`.
 * AI Gateway caps this at 5 string|number|boolean entries (no nested objects).
 * We keep tedi, org, purpose, and hashed session filterable, then pack run/work
 * correlation into the versioned `attribution` string.
 * Attribution only — the enforceable spend ceiling is a gateway-side spending
 * limit (dashboard/API), not this header.
 */
export interface AigMetadata {
	tediId?: string;
	orgId?: string;
	/** One-way hash of the content-bearing session key. */
	sessionKeyHash?: string;
	/** Compact, server-derived trigger class (`cron:<name>`, `operator`, `mcp`,
	 * `email`, `ci`, etc.) so spend can be traced to the initiating surface. */
	source?: string;
	/** Versioned JSON string containing run id and work-item id (or explicit
	 * system purpose). */
	attribution?: string;
	/**
	 * Sign-in subject of the member whose request started this turn. Admission
	 * reads it so member credit caps apply; it is never sent to AI Gateway.
	 * Absent for scheduled and autonomous turns.
	 */
	actingUserId?: string;
	/** Internal usage attribution. Excluded from provider headers. */
	embeddedAttribution?: EmbeddedUsageAttribution;
}

/** OpenAI-shaped token usage (final SSE chunk / JSON body). */
export interface ChatCompletionUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
}

interface ChatCompletionResponse {
	choices?: Array<{
		message?: ChatCompletionMessage;
		finish_reason?: string | null;
	}>;
	usage?: ChatCompletionUsage;
}

interface ChatCompletionToolCall {
	id: string;
	type: "function";
	function?: {
		name?: string;
		arguments?: string;
	};
}

interface ChatCompletionMessage {
	role?: "assistant";
	content?: string | null;
	tool_calls?: ChatCompletionToolCall[];
}

export function azureBaseUrl(env: AzureChatEnv): string {
	const explicit = env.AZURE_OPENAI_BASE_URL?.trim();
	if (explicit) return explicit.replace(/\/+$/, "");
	return `https://${azureResourceName(env)}.openai.azure.com`;
}

/**
 * Resolve the Azure OpenAI resource name for the AI Gateway path
 * (`…/azure-openai/{resource}/…`), from `AZURE_OPENAI_RESOURCE` or an explicit
 * `https://{resource}.openai.azure.com` base URL. Without Tedix's own
 * resource the call names the organization-key placeholder; admission
 * replaces it with the organization's resource or refuses the call.
 */
function azureResourceName(env: AzureChatEnv): string {
	const resource = env.AZURE_OPENAI_RESOURCE?.trim();
	if (resource) return resource;
	const explicit = env.AZURE_OPENAI_BASE_URL?.trim();
	const match = explicit?.match(/^https:\/\/([^.]+)\.openai\.azure\.com/i);
	return match?.[1] ?? AZURE_ORGANIZATION_KEY_RESOURCE;
}

/**
 * Chat-completions URL. When `AI_GATEWAY_ACCOUNT_ID` + `AI_GATEWAY_LLM_ID` are
 * present, route through the AI Gateway Azure
 * provider path so the call is counted and attributable. Missing configuration
 * is an error; there is no direct provider route.
 * https://developers.cloudflare.com/ai-gateway/providers/azureopenai/
 */
/**
 * True when chat routes through the AI Gateway: account + gateway id AND a
 * `CF_AI_GATEWAY_TOKEN`. The gateway is an Authenticated
 * Gateway, so without the token a request would 401. Authenticated Gateway
 * requests omit provider credentials so Cloudflare's stored BYOK key is authoritative.
 */
export function azureGatewayTransport(
	env: AzureChatEnv,
	beforeDispatch?: ProviderBeforeDispatch,
): AiGatewayTransport | null {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	if (!gatewayId) return null;
	return resolveAiGatewayTransport(
		env,
		gatewayId,
		"azure-openai",
		beforeDispatch,
	);
}

export function usingAzureGateway(env: AzureChatEnv): boolean {
	return azureGatewayTransport(env) !== null;
}

/**
 * The fetch an Azure gateway request must be sent with: the Workers AI
 * binding's when `azure-openai` is allowlisted, otherwise the global one.
 */
export function azureGatewayFetch(
	env: AzureChatEnv,
	beforeDispatch?: ProviderBeforeDispatch,
): typeof fetch {
	const transport = azureGatewayTransport(env, beforeDispatch);
	if (!transport)
		throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
	return transport.fetch;
}

/**
 * The gateway's `azure-openai/` provider prefix (binding host or public HTTPS,
 * per `AI_GATEWAY_BINDING_PROVIDERS`) —
 * shared with `azure-gateway-request.ts`'s `gatewayFetch`, which rewrites the AI-SDK's
 * own Azure URL onto this same prefix rather than rebuilding the full
 * URL (it never sees `deployment` directly, only the SDK's finished request).
 */
export function azureGatewayPrefix(env: AzureChatEnv): string {
	const transport = azureGatewayTransport(env);
	if (!transport) {
		throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
	}
	return `${transport.providerRoot}/`;
}

export function azureChatUrl(env: AzureChatEnv, deployment: string): string {
	return `${azureGatewayPrefix(env)}${azureResourceName(env)}/${deployment}/chat/completions?api-version=${env.AZURE_OPENAI_API_VERSION}`;
}

/**
 * Request headers for an Azure chat fetch. Attaches bounded
 * `cf-aig-metadata` for per-tedi/run/work/session attribution when metadata is
 * provided. Empty values are dropped so we never emit blank tags.
 */
/**
 * Normalize {@link AigMetadata} to the five-entry AI Gateway contract.
 * Exceeding the cap is a programming error: silently truncating would destroy
 * the exact cost attribution this header exists to preserve.
 */
export function aigMetadataRecord(
	metadata?: AigMetadata,
): Record<string, string> | null {
	if (!metadata) return null;
	const {
		actingUserId: _member,
		embeddedAttribution: _embedded,
		...gatewayMetadata
	} = metadata;
	const entries = Object.entries(gatewayMetadata).filter(
		([, v]) => typeof v === "string" && v.length > 0,
	);
	if (entries.length > 5) {
		throw new Error(
			`AI Gateway metadata exceeds the 5-entry limit (${entries.length})`,
		);
	}
	return entries.length > 0
		? (Object.fromEntries(entries) as Record<string, string>)
		: null;
}

/** Serialize {@link AigMetadata} into the `cf-aig-metadata` header value. */
export function aigMetadataHeader(metadata?: AigMetadata): string | null {
	const record = aigMetadataRecord(metadata);
	return record ? JSON.stringify(record) : null;
}

export function azureChatHeaders(
	env: AzureChatEnv,
	metadata?: AigMetadata,
): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	const transport = azureGatewayTransport(env);
	if (!transport) {
		throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
	}
	const meta = aigMetadataHeader(metadata);
	if (meta) headers["cf-aig-metadata"] = meta;
	// On the binding transport this is the pre-authenticated sentinel, not a
	// token: the binding channel already carries account identity.
	headers["cf-aig-authorization"] = `Bearer ${transport.authorization}`;
	// Keep the provider-owned billing lane when stored credentials are unavailable.
	headers["cf-aig-no-wholesale"] = "true";
	return headers;
}

/**
 * Non-streaming Azure OpenAI chat call used by the Observer path.
 * Returns the raw `choices[0].message.content` string (or empty).
 */
export interface ObserverCallOptions {
	env: AzureChatEnv & { AZURE_OBSERVER_DEPLOYMENT?: string };
	messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
	/** Image URLs (`data:` or https) appended to the last user message.
	 * Cloudflare Auto Router and Workers AI observer paths reject them. */
	images?: string[];
	temperature?: number;
	maxCompletionTokens?: number;
	/** Response mode. Defaults to `json`; `text` is for prose such as the Brain digest. */
	responseFormat?: "json" | "text";
	signal?: AbortSignal;
	metadata?: AigMetadata;
	/** Private verified caller guard; never part of prompt or attribution. */
	beforeDispatch?: ProviderBeforeDispatch;
	/** Azure deployment for this call, with an environment fallback for Azure. */
	deployment?: string;
}

/**
 * Azure rejects `json_object` mode with a 400 unless some message mentions
 * "json"; reflector prompts that only describe the shape lost every call.
 */
export function withJsonInstruction(
	messages: ObserverCallOptions["messages"],
): ObserverCallOptions["messages"] {
	if (messages.some((message) => /json/i.test(message.content)))
		return messages;
	return [
		...messages,
		{ role: "system", content: "Respond with a single JSON object." },
	];
}

export function fetchAdmittedDirectAzure(
	env: AzureChatEnv,
	admitted: AuthorizedInferenceRequest,
	body: string,
	signal?: AbortSignal | null,
) {
	const headers = new Headers();
	admitted.applyProviderCredential(headers);
	return fetchDirectAzure({
		execution: admitted.execution,
		apiKey: admitted.receipt.providerKeyId ? headers.get("api-key") : null,
		body,
		signal,
		beforeDispatch: admitted.beforeDispatch,
		usage: {
			organizationId: admitted.attribution.orgId!,
			executionId: admitted.receipt.executionId,
		},
		recordUsage: (usage) => recordProviderKeyUsage(env, usage),
	});
}

/** The provider answered with an error status, so it returned no completion. */
export class ObserverProviderResponseError extends Error {
	override name = "ObserverProviderResponseError";
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

export async function observerCompletion(
	opts: ObserverCallOptions,
): Promise<string> {
	const deployment = opts.deployment || opts.env.AZURE_OBSERVER_DEPLOYMENT;
	if (!deployment)
		throw new Error("Azure observer deployment is not configured");
	const transport = azureGatewayTransport(opts.env);
	const url = transport ? azureChatUrl(opts.env, deployment) : null;
	const json = opts.responseFormat !== "text";
	const messages: Array<{ role: string; content: unknown }> = [
		...(json ? withJsonInstruction(opts.messages) : opts.messages),
	];
	if (opts.images?.length) {
		const lastUser = messages.findLastIndex((m) => m.role === "user");
		if (lastUser < 0) throw new Error("Observer images need a user message");
		messages[lastUser] = {
			role: "user",
			content: [
				{ type: "text", text: messages[lastUser]!.content },
				...opts.images.map((url) => ({
					type: "image_url",
					image_url: { url },
				})),
			],
		};
	}
	const body = JSON.stringify({
		messages,
		// GPT-5 reasoning deployments reject `temperature`. Observer quality is
		// schema-constrained, so use the provider default across Azure models.
		max_completion_tokens: opts.maxCompletionTokens ?? 4000,
		...(json ? { response_format: { type: "json_object" } } : {}),
	});
	assertAiRequestSize(body, opts.env.TEDI_MAX_AI_REQUEST_BYTES);
	const signal =
		opts.signal ??
		AbortSignal.timeout(
			resolveAiRequestTimeoutMs(opts.env.TEDI_AI_REQUEST_TIMEOUT_MS),
		);
	const requestGuard = requestInferenceOriginGuard(opts.beforeDispatch);
	const metadata = await authorizeInferenceEntitlement(opts.env, {
		metadata: opts.metadata,
		execution:
			transport && url
				? azureExecutionIdentity({
						url,
						model: deployment,
						accountId: opts.env.AI_GATEWAY_ACCOUNT_ID,
						gatewayId: opts.env.AI_GATEWAY_LLM_ID,
						transportKind: transport.kind,
					})
				: azureDirectExecutionIdentity(deployment, "azure-chat"),
		body,
		beforeDispatch: requestGuard,
		signal,
	});
	const response = isDirectAzure(metadata.execution)
		? await fetchAdmittedDirectAzure(opts.env, metadata, body, signal)
		: await fetchObserverThroughGateway();
	async function fetchObserverThroughGateway() {
		if (!url)
			throw new Error("Azure OpenAI requires authenticated AI Gateway BYOK");
		const headers = new Headers(
			azureChatHeaders(opts.env, metadata.attribution),
		);
		metadata.applyProviderCredential(headers);
		applyAiGatewayCustomCost(headers, metadata.receipt.providerRate);
		signal.throwIfAborted();
		return azureGatewayFetch(opts.env, metadata.beforeDispatch)(
			metadata.restricted
				? regionalAzureGatewayUrl(url, metadata.execution)
				: url,
			{
				method: "POST",
				signal,
				headers,
				...(metadata.restricted ? { redirect: "manual" as const } : {}),
				body,
			},
		);
	}
	if (!response.ok) {
		const detail = await readTextPrefix(response, 2000).catch(() => {
			signal.throwIfAborted();
			return "";
		});
		throw new ObserverProviderResponseError(
			`Azure OpenAI observer ${deployment}: ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`,
			response.status,
		);
	}
	const data = (await response.json()) as ChatCompletionResponse;
	return data.choices?.[0]?.message?.content ?? "";
}
