import {
	VENDOR_KEY_ORIGINS,
	vendorKeyExecutionIdentity,
	type VendorKeyProvider,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	AutoRoutingIdentitySchema,
	type AutoRoutingIdentity,
} from "@tedix/api-contract/schemas/provider-execution-policy";
/**
 * AI Gateway transport resolution.
 *
 * ONE place that decides HOW an AI Gateway request leaves this Worker:
 *
 *   - BINDING (preferred) — `env.AI.fetch()` against
 *     `https://workers-binding.ai/ai-gateway/gateways/{gateway}/{provider}/…`.
 *     That is the public gateway path MINUS the account id: the binding channel
 *     already carries account identity, so there is no API token and no
 *     public-internet hop, and the request body streams through the provider's
 *     NATIVE path untouched (never spliced into a universal-endpoint JSON
 *     envelope, which would copy a multi-MB prompt inside the isolate).
 *   - HTTPS — `https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{provider}/…`
 *     authenticated with `cf-aig-authorization: Bearer <CF_AI_GATEWAY_TOKEN>`.
 *
 * Binding requests reach ONLY gateways in the Worker's OWN Cloudflare account,
 * and a Worker cannot discover its own account id, so it cannot check that for
 * itself. `AI_GATEWAY_BINDING_PROVIDERS` is therefore an explicit,
 * empty-by-default allowlist of the AI Gateway provider path segments whose
 * gateway is known to be in-account (ordinary Worker config, alongside
 * `AI_GATEWAY_ACCOUNT_ID`/`AI_GATEWAY_LLM_ID`). Any provider not listed resolves
 * to the HTTPS path with its token — that is how a deployment whose gateway
 * lives in a DIFFERENT account, or a provider that cannot ride the binding at
 * all, is configured.
 *
 * Shared by every Worker that talks to an AI Gateway (the kernel in `apps/api`
 * and the Agent runtime in `apps/tedi-runtime`). Resolution is pure env →
 * transport: nothing here knows or tests which app is calling.
 */

/** Private caller closure, never serialized as attribution or request configuration. */
export type ProviderBeforeDispatch = () => void;
/** Refusal before the wire is neither a provider failure nor a provider usage receipt. */
export class ProviderDispatchGuardError extends Error {
	readonly phase = "before_dispatch";
	readonly providerRequestSent = false;
	constructor(cause: unknown) {
		super("Provider dispatch authority rejected", { cause });
		this.name = "ProviderDispatchGuardError";
	}
}
/** No await may separate this check from the actual provider send. */
export function assertProviderDispatchReady(
	beforeDispatch?: ProviderBeforeDispatch,
): void {
	if (beforeDispatch === undefined) return;
	try {
		const result: unknown = beforeDispatch();
		if (result !== undefined) {
			// TS permits async functions where void is expected. Deny them without awaiting;
			// consume an eventual rejection so invalid async guards cannot leak unhandled errors.
			if (
				result !== null &&
				(typeof result === "object" || typeof result === "function") &&
				typeof (result as { then?: unknown }).then === "function"
			)
				void Promise.resolve(result).catch(() => {});
			throw new Error(
				"Provider dispatch guard must return synchronously without a value",
			);
		}
	} catch (cause) {
		throw new ProviderDispatchGuardError(cause);
	}
}

/** Longest provider message an error carries; longer raw bodies are dropped. */
const ERROR_DETAIL_MAX_CHARS = 120;
/** Shortest message token that counts as an echo of the request. */
const REDACT_MIN_TOKEN_CHARS = 4;

/**
 * String values of the request body (never its keys), so a provider message
 * can be checked for echoed prompt text without redacting our own schema words
 * (`messages`, `content`, `model`) out of an otherwise structural message.
 */
function requestBodyText(requestBody: string | undefined): string {
	if (!requestBody) return "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(requestBody);
	} catch {
		return requestBody;
	}
	const values: string[] = [];
	const stack: unknown[] = [parsed];
	while (stack.length > 0) {
		const node = stack.pop();
		if (typeof node === "string") values.push(node);
		else if (Array.isArray(node)) stack.push(...node);
		else if (node && typeof node === "object")
			stack.push(...Object.values(node));
	}
	return values.join("\n");
}

/** Replace every message token that also occurs in the request body. */
function redactEchoedRequest(message: string, requestText: string): string {
	if (!requestText) return message;
	return message.replace(/[^\s"'`,:;(){}[\]]+/g, (token) =>
		token.length >= REDACT_MIN_TOKEN_CHARS && requestText.includes(token)
			? "[redacted]"
			: token,
	);
}

function structuredField(
	node: unknown,
	key: "message" | "code" | "type",
): string | number | undefined {
	if (!node || typeof node !== "object") return undefined;
	const value = (node as Record<string, unknown>)[key];
	return typeof value === "string" || typeof value === "number"
		? value
		: undefined;
}

/**
 * Reduce a provider error body to the fields that explain the failure. JSON
 * bodies keep `code`, `type` and a capped `message` (from `error`, `errors[0]`
 * or the root); a short plain body is kept verbatim; anything else is dropped,
 * so a validation error that quotes the offending field can never carry the
 * prompt into Work comments, run logs or Deck cards.
 */
function safeErrorDetail(detail: string, requestBody?: string): string {
	const requestText = requestBodyText(requestBody);
	let parsed: unknown;
	try {
		parsed = JSON.parse(detail);
	} catch {
		const trimmed = detail.trim();
		return trimmed.length <= ERROR_DETAIL_MAX_CHARS
			? redactEchoedRequest(trimmed, requestText)
			: "";
	}
	if (!parsed || typeof parsed !== "object") return "";
	const root = parsed as Record<string, unknown>;
	const nested =
		root.error ?? (Array.isArray(root.errors) ? root.errors[0] : undefined);
	const source = nested && typeof nested === "object" ? nested : root;
	const rawMessage =
		typeof nested === "string" ? nested : structuredField(source, "message");
	const structured: Record<string, string | number> = {};
	const code = structuredField(source, "code");
	if (code !== undefined) structured.code = code;
	const type = structuredField(source, "type");
	if (type !== undefined) structured.type = type;
	if (typeof rawMessage === "string" || typeof rawMessage === "number")
		structured.message = redactEchoedRequest(
			String(rawMessage),
			requestText,
		).slice(0, ERROR_DETAIL_MAX_CHARS);
	return Object.keys(structured).length > 0 ? JSON.stringify(structured) : "";
}

/**
 * AI Gateway answers a provider-rejected credential with 401 and Cloudflare
 * error code 2009 (changelog 2026-10-06). Name it first so the capped turn
 * error says what to fix and the provider-error classifier seals it.
 *
 * The error message must never contain prompt text: it propagates into Work
 * comments, run logs and Deck cards that other principals read. `requestBody`
 * is the serialized request, used only to redact echoes from the provider's
 * message; it is never included.
 */
export function aiGatewayHttpError(
	label: string,
	status: number,
	statusText: string,
	detail: string,
	requestBody?: string,
): Error {
	const credential =
		status === 401 || /"code"\s*:\s*2009\b/.test(detail)
			? " — AI Gateway rejected the provider credential; check the gateway's provider key and token"
			: "";
	const safeDetail = safeErrorDetail(detail, requestBody);
	return Object.assign(
		new Error(
			`${label}: ${status} ${statusText}${credential}${safeDetail ? ` — ${safeDetail}` : ""}`,
		),
		{ statusCode: status },
	);
}

/** AI Gateway provider path segments this deployment routes through. */
export type AiGatewayProvider =
	| "workers-ai"
	| "azure-openai"
	| "aws-bedrock"
	| "google-ai-studio"
	| "anthropic"
	| "openai";

/** Env surface the transport reads. Every field is optional and read defensively. */
export interface AiGatewayTransportEnv {
	/**
	 * Workers AI binding. Also the gateway transport — see the note at
	 * {@link resolveAiGatewayTransport}'s binding-resolution site.
	 */
	AI?: Ai;
	AI_GATEWAY_ACCOUNT_ID?: string;
	CF_AI_GATEWAY_TOKEN?: string;
	/**
	 * Comma-separated allowlist of {@link AiGatewayProvider} segments served by
	 * an in-account gateway, which may therefore ride the Workers AI binding.
	 * Unset/empty → every provider stays on the HTTPS + token path.
	 */
	AI_GATEWAY_BINDING_PROVIDERS?: string;
	/** Deployment-owned Auto Router candidate restrictions; never caller input. */
	AI_GATEWAY_AUTO_ALLOWED_PROVIDERS?: string;
	AI_GATEWAY_AUTO_ALLOWED_MODELS?: string;
	AI_GATEWAY_AUTO_ALLOWED_IMAGE_MODELS?: string;
}

/**
 * AI Gateway rejects a request carrying no recognized auth header before
 * dispatch. Binding calls are pre-authenticated in-account, so this sentinel
 * satisfies that check; the gateway recognizes and strips it rather than
 * treating it as a BYOK provider key.
 */
export const AI_GATEWAY_BINDING_AUTH = "cloudflare-gateway-binding";

export interface AiGatewayTransport {
	kind: "binding" | "https";
	/** Provider root for this gateway, without a trailing slash. */
	providerRoot: string;
	/** Bearer value for `cf-aig-authorization`. */
	authorization: string;
	/** The fetch the request must be sent with. */
	fetch: typeof fetch;
}

export interface CloudflareAutoRouterRequest {
	body: string;
	/** Original admitted deployment capture, supplied by the owning model adapter. */
	autoRouting: Readonly<AutoRoutingIdentity>;
	attribution?: Record<string, string>;
	sessionId?: string;
	/** Routes requests sharing a prompt prefix to one instance; defaults to sessionId. */
	affinityKey?: string;
	turnId?: string;
	signal?: AbortSignal;
}

export interface CloudflareAutoRouterResult {
	body: unknown;
	routedModel: string | null;
	routingReason: string | null;
	routingDecisionId: string | null;
	requestId: string | null;
}

/** Validate deployment-owned candidate policy before reserving paid inference. */
export function cloudflareAutoRouterCandidateHeaders(
	env: AiGatewayTransportEnv,
	messages: unknown,
): Record<string, string> {
	const headers: Record<string, string> = {};
	const hasImage =
		Array.isArray(messages) &&
		messages.some(
			(message) =>
				Array.isArray(message?.content) &&
				message.content.some(
					(part: { type?: unknown } | null) => part?.type === "image_url",
				),
		);
	if (hasImage && !env.AI_GATEWAY_AUTO_ALLOWED_IMAGE_MODELS?.trim())
		throw new Error("Auto Router image candidate pool is not configured");
	const modelPool = hasImage
		? env.AI_GATEWAY_AUTO_ALLOWED_IMAGE_MODELS
		: env.AI_GATEWAY_AUTO_ALLOWED_MODELS;
	for (const [header, raw] of [
		["cf-aig-allowed-providers", env.AI_GATEWAY_AUTO_ALLOWED_PROVIDERS],
		["cf-aig-allowed-models", modelPool],
	] as const) {
		if (raw === undefined) continue;
		const entries = raw.split(",").map((entry) => entry.trim());
		if (
			entries.some(
				(entry) => !/^[a-zA-Z0-9@][a-zA-Z0-9@/_.:-]*$/.test(entry),
			) ||
			/[\r\n]/.test(raw)
		) {
			throw new Error(`Invalid deployment configuration for ${header}`);
		}
		headers[header] = entries.join(",");
	}
	return headers;
}

export function captureCloudflareAutoRouting(
	env: AiGatewayTransportEnv,
	messages: unknown,
): Readonly<AutoRoutingIdentity> {
	const headers = cloudflareAutoRouterCandidateHeaders(env, messages);
	const modality =
		Array.isArray(messages) &&
		messages.some(
			(m) =>
				Array.isArray(m?.content) &&
				m.content.some(
					(p: { type?: unknown } | null) => p?.type === "image_url",
				),
		)
			? "image"
			: "text";
	const allowedProviders =
		headers["cf-aig-allowed-providers"]?.split(",") ?? null;
	const allowedModels = headers["cf-aig-allowed-models"]?.split(",") ?? null;
	const routing = AutoRoutingIdentitySchema.parse({
		version: 1,
		modality,
		mode:
			allowedProviders === null && allowedModels === null
				? "unrestricted"
				: "restricted",
		allowedProviders,
		allowedModels,
	});
	Object.freeze(routing.allowedProviders);
	Object.freeze(routing.allowedModels);
	return Object.freeze(routing);
}

/**
 * Call Auto Router through its documented authenticated `compat` endpoint.
 * The binding provider path is intentionally not guessed here: Cloudflare's
 * Auto Router documentation currently specifies the HTTPS endpoint exactly.
 */
export async function openCloudflareAutoRouterResponse(
	env: AiGatewayTransportEnv,
	gatewayId: string,
	request: CloudflareAutoRouterRequest,
	beforeDispatch?: ProviderBeforeDispatch,
): Promise<Response> {
	request.signal?.throwIfAborted();
	const account = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const gateway = gatewayId.trim();
	const token = env.CF_AI_GATEWAY_TOKEN?.trim();
	if (!account || !gateway || !token) {
		throw new Error(
			"cloudflare auto router requires AI_GATEWAY_ACCOUNT_ID, AI_GATEWAY_LLM_ID, and CF_AI_GATEWAY_TOKEN",
		);
	}
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"cf-aig-authorization": `Bearer ${token}`,
	};
	const routing = AutoRoutingIdentitySchema.parse(request.autoRouting);
	if (routing.allowedProviders !== null)
		headers["cf-aig-allowed-providers"] = routing.allowedProviders.join(",");
	if (routing.allowedModels !== null)
		headers["cf-aig-allowed-models"] = routing.allowedModels.join(",");
	if (request.attribution && Object.keys(request.attribution).length > 0) {
		headers["cf-aig-metadata"] = JSON.stringify(request.attribution);
	}
	if (request.sessionId?.trim()) {
		headers["cf-aig-session-id"] = request.sessionId.trim();
	}
	// Prefix caching only hits on the model instance that holds the cached
	// prompt; affinity keeps requests sharing that prefix on one instance.
	const affinity = request.affinityKey?.trim() || request.sessionId?.trim();
	if (affinity) headers["x-session-affinity"] = affinity;
	if (request.turnId?.trim()) headers["cf-aig-turn-id"] = request.turnId.trim();

	assertProviderDispatchReady(beforeDispatch);
	const response = await fetch(
		`https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(account)}/${encodeURIComponent(gateway)}/compat/chat/completions`,
		{
			method: "POST",
			headers,
			body: request.body,
			signal: request.signal,
		},
	);
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw aiGatewayHttpError(
			"cloudflare auto router",
			response.status,
			response.statusText,
			detail,
			request.body,
		);
	}
	return response;
}

export async function callCloudflareAutoRouter(
	env: AiGatewayTransportEnv,
	gatewayId: string,
	request: CloudflareAutoRouterRequest,
	beforeDispatch?: ProviderBeforeDispatch,
): Promise<CloudflareAutoRouterResult> {
	const response = await openCloudflareAutoRouterResponse(
		env,
		gatewayId,
		request,
		beforeDispatch,
	);
	return {
		body: await response.json(),
		routedModel: response.headers.get("cf-aig-routed-model"),
		routingReason: response.headers.get("cf-aig-routing-reason"),
		routingDecisionId: response.headers.get("cf-aig-routing-decision-id"),
		requestId: response.headers.get("cf-aig-request-id"),
	};
}

/**
 * `Ai#fetch` exists at runtime but `@cloudflare/workers-types`' `Ai` does not
 * declare it, so the binding is reached structurally.
 */
interface AiFetchBinding {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/**
 * The URL already names the gateway route on the binding's host, so the
 * binding's fetch passes input and init straight through — no rewriting, no
 * body copy.
 */
function bindingFetch(
	binding: Ai,
	beforeDispatch?: ProviderBeforeDispatch,
): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		assertProviderDispatchReady(beforeDispatch);
		return (binding as unknown as AiFetchBinding).fetch(input, init);
	}) as typeof fetch;
}

/** Parse the allowlist once; a stray blank entry never enables a provider. */
function aiGatewayBindingProviders(raw?: string): Set<string> {
	return new Set(
		(raw ?? "")
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0),
	);
}

/**
 * Resolve the transport for one provider on one gateway, or `null` when neither
 * transport is configured.
 */
export function resolveAiGatewayTransport(
	env: AiGatewayTransportEnv,
	gatewayId: string,
	provider: AiGatewayProvider,
	beforeDispatch?: ProviderBeforeDispatch,
): AiGatewayTransport | null {
	const gateway = gatewayId.trim();
	if (!gateway) return null;

	// Binding-resolution site. A deployment opts a provider OUT of the binding
	// transport by leaving it out of AI_GATEWAY_BINDING_PROVIDERS — NEVER by
	// removing the `AI` binding from wrangler.jsonc. The binding is not only
	// this transport: `env.AI.toMarkdown()` backs PDF/document content
	// ingestion elsewhere in this Worker, and unbinding would break that too.
	const binding = env.AI;
	if (
		binding &&
		aiGatewayBindingProviders(env.AI_GATEWAY_BINDING_PROVIDERS).has(provider)
	) {
		return {
			kind: "binding",
			providerRoot: `https://workers-binding.ai/ai-gateway/gateways/${gateway}/${provider}`,
			authorization: AI_GATEWAY_BINDING_AUTH,
			fetch: bindingFetch(binding, beforeDispatch),
		};
	}

	const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const token = env.CF_AI_GATEWAY_TOKEN?.trim();
	if (!accountId || !token) return null;
	return {
		kind: "https",
		providerRoot: `https://gateway.ai.cloudflare.com/v1/${accountId}/${gateway}/${provider}`,
		authorization: token,
		// Workers rejects the global fetch called with another `this`
		// (`transport.fetch(...)`), so it is always wrapped.
		fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
			assertProviderDispatchReady(beforeDispatch);
			return fetch(input, init);
		}) as typeof fetch,
	};
}

export interface BedrockEnv extends AiGatewayTransportEnv {
	AI_GATEWAY_LLM_ID?: string;
	/** AWS account owning the gateway's Bedrock key and the key's source region. */
	AWS_BEDROCK_ACCOUNT_ID?: string;
	AWS_BEDROCK_REGION?: string;
}

export function resolveBedrockGateway(env: BedrockEnv) {
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const gatewayAccountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const account = env.AWS_BEDROCK_ACCOUNT_ID?.trim();
	const region = env.AWS_BEDROCK_REGION?.trim();
	if (!gatewayId || !gatewayAccountId || !account || !region) return null;
	const transport = resolveAiGatewayTransport(env, gatewayId, "aws-bedrock");
	return transport
		? { transport, gatewayId, gatewayAccountId, account, region }
		: null;
}

/** Resolve an own-key vendor destination using the same native API on either transport. */
export function resolveVendorKeyRoute(
	env: AiGatewayTransportEnv & { AI_GATEWAY_LLM_ID?: string },
	vendor: VendorKeyProvider,
	model: string,
) {
	// Gemini places the model in the request path, so accept only one model name.
	if (
		vendor === "google-ai-studio" &&
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model)
	)
		return null;
	const id = env.AI_GATEWAY_LLM_ID?.trim();
	const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const transport =
		id && accountId ? resolveAiGatewayTransport(env, id, vendor) : null;
	const execution = vendorKeyExecutionIdentity({
		provider: vendor,
		model,
		gateway:
			transport && id && accountId
				? { id, accountId, kind: transport.kind }
				: undefined,
	});
	const providerRoot =
		transport?.providerRoot ??
		VENDOR_KEY_ORIGINS[vendor] + (vendor === "openai" ? "/v1" : "");
	return { transport, execution, providerRoot };
}

/**
 * Send a provider key admission handed out, in the header its vendor reads;
 * AI Gateway then uses it instead of the gateway's stored key. A regional
 * pool's key keeps the call out of gateway logs. An organization's own key
 * (`ownKey`) keeps the log, which prices the call for its spend limit.
 */
export function applyProviderApiKey(
	headers: Headers,
	input: { provider: string; apiKey: string; ownKey: boolean },
): void {
	headers.delete("api-key");
	headers.delete("x-api-key");
	headers.delete("authorization");
	headers.delete("x-goog-api-key");
	if (input.provider === "anthropic") headers.set("x-api-key", input.apiKey);
	else if (input.provider === "google-ai-studio")
		headers.set("x-goog-api-key", input.apiKey);
	else if (input.provider === "openai" || input.provider === "workers-ai")
		headers.set("authorization", `Bearer ${input.apiKey}`);
	else headers.set("api-key", input.apiKey);
	headers.set("cf-aig-collect-log", input.ownKey ? "true" : "false");
	headers.set("cf-aig-skip-cache", "true");
}

/** Keep the admitted gateway and model while selecting its verified regional resource. */
export function regionalAzureGatewayUrl(
	url: string,
	execution: { provider: string; providerResource: string | null },
): string {
	if (execution.provider !== "azure-openai" || !execution.providerResource)
		return url;
	const parsed = new URL(url);
	if (!/\/azure-openai\/[^/]+\//.test(parsed.pathname))
		throw new Error("Regional Azure routing requires a gateway provider path");
	parsed.pathname = parsed.pathname.replace(
		/(\/azure-openai\/)[^/]+\//,
		`$1${execution.providerResource}/`,
	);
	return parsed.href;
}

/** Rates in microUSD per million tokens, as the governed rate table stores them. */
export interface AiGatewayTokenRates {
	inputMicrousdPerMillion: number;
	outputMicrousdPerMillion: number;
	cacheReadMicrousdPerMillion: number;
	cacheWriteMicrousdPerMillion: number;
}

/** Exact decimal USD per token (microUSD per million / 1e12), never exponent notation. */
function usdPerToken(microusdPerMillion: number): string {
	if (!Number.isSafeInteger(microusdPerMillion) || microusdPerMillion < 0)
		throw new Error("Invalid governed token rate");
	const digits = String(microusdPerMillion).padStart(13, "0");
	const fraction = digits.slice(-12).replace(/0+$/, "");
	const whole = digits.slice(0, -12);
	return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * `cf-aig-custom-cost` value for one governed Azure rate. Without it AI
 * Gateway estimates cost from Cloudflare's public price list, which misprices
 * Azure. https://developers.cloudflare.com/ai-gateway/configuration/custom-costs/
 *
 * Azure counts cache-write tokens inside its input total, but AI Gateway
 * charges them again on top of input (observed 18 Nov 2026; cache reads are
 * subtracted correctly). Sending only the cache-write premium over the input
 * price makes the gateway total equal the governed cost.
 */
export function aiGatewayCustomCost(rate: AiGatewayTokenRates): string {
	const cacheWritePremium = Math.max(
		0,
		rate.cacheWriteMicrousdPerMillion - rate.inputMicrousdPerMillion,
	);
	return `{"per_token_in":${usdPerToken(rate.inputMicrousdPerMillion)},"per_token_out":${usdPerToken(rate.outputMicrousdPerMillion)},"per_cache_read_token":${usdPerToken(rate.cacheReadMicrousdPerMillion)},"per_cache_write_token":${usdPerToken(cacheWritePremium)}}`;
}

/** Price the request at the admitted rate; without one, send no override. */
export function applyAiGatewayCustomCost(
	headers: Headers,
	rate: AiGatewayTokenRates | null | undefined,
): void {
	if (rate) headers.set("cf-aig-custom-cost", aiGatewayCustomCost(rate));
	else headers.delete("cf-aig-custom-cost");
}
