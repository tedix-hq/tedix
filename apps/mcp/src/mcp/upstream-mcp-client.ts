/**
 * One proxied `tools/call` against an upstream MCP server, through the
 * official SDK v2 client.
 *
 * `versionNegotiation: 'auto'` probes `server/discover` and falls back to the
 * 2025 `initialize` handshake; the verdict is remembered per upstream endpoint
 * and fed back as `connect({ prior })`, so a warm call to a 2026-07-28
 * upstream is the single `tools/call` request. First-party modern-only
 * bindings (the tedi runtime, Docs) are seeded with a fixed modern verdict and
 * never probe: a transient or auth-negative discovery must surface on the
 * actual call, never trigger an invalid legacy handshake.
 *
 * `tools/call` is never re-sent by the SDK: input_required auto-fulfilment is
 * off and the explicit tool definition disables its `-32020` list-and-resend.
 * Protocol retries stay explicit here because the upstream did not execute
 * the rejected call: one `HeaderMismatch` retry with
 * the upstream's current schema, and bounded agent-in-the-loop
 * `input_required` rounds resolved by the deterministic elicitation filler.
 * Google transient failures additionally get bounded backoff for catalog-declared
 * read-only tools; write outcomes are never replayed after a provider failure.
 */

import {
	Client,
	type DiscoverResult,
	type PriorDiscovery,
	ProtocolError,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
	StreamableHTTPClientTransport,
	type Tool,
	UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/client";
import {
	boundMcpResponse,
	ResponseTooLargeError,
} from "@tedix/mcp-shared/bounded-mcp-response";
import { resolveInputRequestsDeterministic } from "@tedix/mcp-shared/elicitation-fill";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_TASKS_EXTENSION,
	readInputRequiredResult,
} from "@tedix/mcp-shared/protocol";
import * as z from "zod";
import {
	type GoogleMcpStage,
	googleMcpStageFromRequestBody,
	googleProviderFailure,
	isGoogleMcp,
} from "./google-provider-error";
import { createMcpLogger } from "../log";
import { setBoundedCacheEntry } from "../lib/bounded-cache";
import { timingSafeEqual } from "@tedix/worker-kit/crypto";
import {
	providerIdentityDigest,
	validProviderIdentityProbeProfile,
	type ProviderIdentityProbeProfile,
} from "./provider-identity-probe";

export type UpstreamProtocolEra = "modern_2026" | "legacy_streamable_2025";

export interface UpstreamToolCall {
	url: string;
	fetcher: typeof globalThis.fetch;
	/** Auth, tracing, attribution, and config-declared headers for every hop. */
	headers: Record<string, string>;
	toolName: string;
	readOnly?: boolean;
	args: Record<string, unknown>;
	/** D1 input schema; its `x-mcp-header` bindings drive `Mcp-Param-*`. */
	toolInputSchema?: Record<string, unknown>;
	/** Request `_meta` on a 2026-07-28 connection (protocol keys are added). */
	modernMeta?: Record<string, unknown>;
	/** Request `_meta` on a 2025-era session. */
	legacyMeta?: Record<string, unknown>;
	/** First-party binding that always serves the modern revision. */
	modernOnly: boolean;
	signal: AbortSignal;
	timeoutMs: number;
	/**
	 * Whether the downstream caller opted into the Tasks extension
	 * (`io.modelcontextprotocol/tasks`). When true, the tasks extension is
	 * declared toward the upstream on the modern era so a task-capable
	 * upstream may answer `tools/call` with CreateTaskResult.
	 */
	clientSupportsTasks?: boolean;
	/** Recheck connection policy after an upstream pause, before any replay. */
	reauthorize?: () => Promise<{ status: number; error: string } | undefined>;
	/** Internal only: constructed from an owner-reviewed immutable profile. */
	identityProbe?: {
		profile: ProviderIdentityProbeProfile;
		binding: string;
		secret: string;
		expectedDigest: string;
		assertions?: Array<{ path: string[]; value: string }>;
		revalidate: () => Promise<boolean>;
	};
}

class IdentityProbeRejected extends Error {}

/** The upstream could not answer an identity probe; nothing says the identity is wrong. */
export class UpstreamIdentityProbeUnavailable extends Error {
	constructor(options: { cause: unknown }) {
		super("Provider identity probe unavailable", options);
	}
}

const identityProbeLog = createMcpLogger("mcp.upstream.identity_probe");

/**
 * A provider answer that rejects the probe (auth refused, other 4xx, or a
 * JSON-RPC error) is a verdict. Timeouts, 408/429, 5xx and transport faults
 * are not.
 */
function isIdentityProbeRejection(error: unknown): boolean {
	if (error instanceof SdkHttpError)
		return (
			error.status >= 400 &&
			error.status < 500 &&
			error.status !== 408 &&
			error.status !== 429
		);
	return error instanceof ProtocolError;
}

function logIdentityProbeUnavailable(
	url: string,
	toolName: string,
	error: unknown,
	signal: AbortSignal,
): void {
	let serverHost: string | undefined;
	try {
		serverHost = new URL(url).hostname;
	} catch {
		serverHost = undefined;
	}
	const timedOut =
		signal.aborted ||
		(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout);
	identityProbeLog.warn("Provider identity probe unavailable", {
		event: "identity_probe.unavailable",
		...(serverHost ? { serverHost } : {}),
		toolName,
		...(error instanceof SdkHttpError ? { status: error.status } : {}),
		errorClass: error instanceof Error ? error.constructor.name : typeof error,
		outcome: timedOut ? "timeout" : "unavailable",
	});
}

export type UpstreamToolOutcome =
	| {
			ok: true;
			era: UpstreamProtocolEra;
			/** CallToolResult, or an input_required result the edge could not fulfil. */
			result: Record<string, unknown>;
	  }
	| {
			ok: false;
			status: number;
			error: string;
			providerStatus?: number;
			providerCode?: string;
			providerReason?: string;
			providerStage?: GoogleMcpStage;
			retrySafe?: boolean;
			retryAfterMs?: number;
	  };

const googleMcpLog = createMcpLogger("mcp.upstream.google");

function logGoogleMcpFailure(
	url: string,
	toolName: string,
	failure: ReturnType<typeof googleProviderFailure>,
	fallbackStage: GoogleMcpStage,
): void {
	let serverHost: string | undefined;
	try {
		serverHost = new URL(url).hostname;
	} catch {
		serverHost = undefined;
	}
	const reason = failure.providerReason ?? failure.providerCode;
	googleMcpLog.warn("Google MCP request failed", {
		event: "google_mcp.request_failed",
		...(serverHost ? { serverHost } : {}),
		toolName,
		step: failure.providerStage ?? fallbackStage,
		...(failure.providerStatus !== undefined
			? { status: failure.providerStatus }
			: {}),
		...(reason ? { reason } : {}),
		outcome:
			failure.providerStatus === 401 || failure.providerStatus === 403
				? "denied"
				: failure.retrySafe
					? "unavailable"
					: "invalid",
	});
}

const CLIENT_INFO = { name: "tedix-mcp-proxy", version: "1.0.0" };
const MAX_INPUT_ROUNDS = 8;
const MAX_TOOL_LIST_PAGES = 20;
const HEADER_MISMATCH = -32_020;

// Tedix resolves elicitation agent-in-the-loop, so a conformant upstream may
// elicit through the proxy (MRTR: a server must not send an inputRequests
// entry the client did not declare). Declared per request on the modern era
// only: a 2025-era session has no input_required vocabulary to answer with.
const MODERN_CLIENT_CAPABILITIES = { elicitation: { form: {} } };

const FIRST_PARTY_MODERN: PriorDiscovery = {
	kind: "modern",
	discover: {
		supportedVersions: [MCP_MODERN_PROTOCOL_VERSION],
		capabilities: { tools: {} },
	} as DiscoverResult,
};

// The era of an upstream is a property of its deployment, so the verdict is
// remembered per endpoint (origin + path) for a bounded TTL: an upgrade is
// picked up within one TTL, and any failed call evicts the entry so the next
// call re-probes. Only verdicts from a successful connect are stored.
const ERA_TTL_MS = 10 * 60 * 1000;
const MAX_ERA_ENTRIES = 100;
const upstreamEras = new Map<
	string,
	{ prior: PriorDiscovery; expiresAt: number }
>();

function eraKey(url: string): string {
	try {
		const u = new URL(url);
		return `${u.origin}${u.pathname}`;
	} catch {
		return url;
	}
}

function rememberedEra(key: string): PriorDiscovery | undefined {
	const entry = upstreamEras.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt > Date.now()) return entry.prior;
	upstreamEras.delete(key);
	return undefined;
}

function rememberEra(key: string, client: Client): void {
	const era = client.getProtocolEra();
	const discover = client.getDiscoverResult();
	const prior: PriorDiscovery | undefined =
		era === "legacy"
			? { kind: "legacy" }
			: era === "modern" && discover
				? { kind: "modern", discover }
				: undefined;
	if (!prior) return;
	setBoundedCacheEntry(
		upstreamEras,
		key,
		{ prior, expiresAt: Date.now() + ERA_TTL_MS },
		MAX_ERA_ENTRIES,
	);
}

/** Test-only: forget every remembered upstream protocol era. */
/** @internal */
export function resetUpstreamEraCache(): void {
	upstreamEras.clear();
}

// Protocol-owned headers are the transport's; a config-declared value must
// never smuggle a session or a modern header onto the other era.
function callerHeaders(headers: Record<string, string>): Headers {
	const out = new Headers();
	// Headers iteration yields lower-cased names.
	for (const [name, value] of new Headers(headers)) {
		if (
			name !== "mcp-protocol-version" &&
			name !== "mcp-method" &&
			name !== "mcp-name" &&
			name !== "mcp-session-id" &&
			!name.startsWith("mcp-param-")
		) {
			out.append(name, value);
		}
	}
	return out;
}

function responseCookies(headers: Headers): string | undefined {
	const values =
		(headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ??
		(headers.get("set-cookie") ? [headers.get("set-cookie") as string] : []);
	const cookies = values
		.map((value) => value.split(";", 1)[0]?.trim())
		.filter((value): value is string => Boolean(value));
	return cookies.length > 0 ? cookies.join("; ") : undefined;
}

function newClient(): Client {
	return new Client(CLIENT_INFO, {
		versionNegotiation: { mode: "auto" },
		inputRequired: { autoFulfill: false },
		listMaxPages: MAX_TOOL_LIST_PAGES,
	});
}

/** The transport-only slice shared by tools/call and tasks/* calls. */
interface UpstreamCallTarget {
	url: string;
	fetcher: typeof globalThis.fetch;
	headers: Record<string, string>;
	signal: AbortSignal;
}

function upstreamTransport(
	call: UpstreamCallTarget,
	responseLimit: AbortController,
): StreamableHTTPClientTransport {
	// A 2025-era upstream may pin its session to a backend with a cookie.
	let cookie: string | undefined;
	// Call the fetcher unbound: invoked as `call.fetcher(...)`, workerd's
	// native fetch sees `call` as `this` and throws "Illegal invocation".
	const { fetcher } = call;
	return new StreamableHTTPClientTransport(new URL(call.url), {
		requestInit: { headers: callerHeaders(call.headers) },
		fetch: async (input, init) => {
			// One call never listens for server-initiated messages; answer the
			// standalone SSE GET the 2025 handshake opens locally.
			if (init?.method === "GET") return new Response(null, { status: 405 });
			const headers = new Headers(init?.headers);
			if (cookie && !headers.has("cookie")) headers.set("Cookie", cookie);
			const response = await fetcher(String(input), {
				...init,
				headers,
				signal: init?.signal
					? AbortSignal.any([init.signal, call.signal])
					: call.signal,
			});
			cookie = responseCookies(response.headers) ?? cookie;
			// The SDK may consume SSE in the background or swallow HTTP error
			// body read failures. Abort its pending request in either case.
			return boundMcpResponse(response, (error) => responseLimit.abort(error));
		},
	});
}

/**
 * The `auto` probe failed with a 5xx or a network error (connection reset or
 * closed). The SDK reports both as `EraNegotiationFailed`; a 401/403 probe
 * answer carries an HTTP auth code instead and a timeout `RequestTimeout`.
 */
function isProbeOutage(error: unknown): boolean {
	return (
		error instanceof SdkError &&
		error.code === SdkErrorCode.EraNegotiationFailed
	);
}

/**
 * Open one negotiated client connection to an upstream. Uses the remembered
 * era (or the first-party modern seed) when present; many 2025-era servers
 * answer the unknown `server/discover` probe with a 5xx or drop the
 * connection, so that probe outage runs the plain initialize handshake once
 * on a fresh connection. 401/403 on the probe stays an auth failure. Only
 * verdicts from a successful connect are remembered.
 */
async function connectUpstreamClient(
	call: UpstreamCallTarget & { modernOnly: boolean },
	requestOptions: { signal: AbortSignal; timeout: number },
	key: string,
	responseLimit: AbortController,
): Promise<Client> {
	const prior = call.modernOnly ? FIRST_PARTY_MODERN : rememberedEra(key);
	let client = newClient();
	try {
		await client.connect(upstreamTransport(call, responseLimit), {
			...requestOptions,
			...(prior ? { prior } : {}),
		});
	} catch (error) {
		if (prior || requestOptions.signal.aborted || !isProbeOutage(error))
			throw error;
		await client.close().catch(() => {});
		client = newClient();
		await client.connect(upstreamTransport(call, responseLimit), {
			...requestOptions,
			prior: { kind: "legacy" },
		});
	}
	if (!call.modernOnly) rememberEra(key, client);
	return client;
}

export async function callUpstreamMcpTool(
	call: UpstreamToolCall,
): Promise<UpstreamToolOutcome> {
	const google = isGoogleMcp(call.url);
	for (let attempt = 0; ; attempt++) {
		if (attempt > 0) {
			const denied = await call.reauthorize?.();
			if (denied) return { ok: false, ...denied };
		}
		const outcome = await callUpstreamMcpToolOnce(call);
		if (
			outcome.ok ||
			!google ||
			!outcome.retrySafe ||
			attempt >= 2 ||
			call.signal.aborted ||
			(outcome.retryAfterMs ?? 0) > call.timeoutMs
		)
			return outcome;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				call.signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(
				done,
				Math.max(250 * 2 ** attempt, outcome.retryAfterMs ?? 0),
			);
			call.signal.addEventListener("abort", done, { once: true });
		});
		if (call.signal.aborted) return outcome;
	}
}

/** Service-only preparation. The caller must first resolve and authorize an
 * immutable owner-reviewed profile and server-owned mount and credentials. */
export async function prepareUpstreamIdentityProbe(input: {
	url: string;
	fetcher: typeof globalThis.fetch;
	headers: Record<string, string>;
	modernOnly: boolean;
	signal: AbortSignal;
	timeoutMs: number;
	profile: ProviderIdentityProbeProfile;
	binding: string;
	secret: string;
	assertions?: Array<{ path: string[]; value: string }>;
}): Promise<string | null> {
	// Resolves null when the provider rejects the probe or the digest cannot be
	// formed; throws UpstreamIdentityProbeUnavailable on a timeout or outage.
	if (
		!validProviderIdentityProbeProfile(input.profile) ||
		!input.binding ||
		!input.secret
	)
		return null;
	const call: UpstreamToolCall = {
		url: input.url,
		fetcher: input.fetcher,
		headers: input.headers,
		modernOnly: input.modernOnly,
		signal: input.signal,
		timeoutMs: input.timeoutMs,
		toolName: input.profile.operation,
		args: {},
	};
	const responseLimit = new AbortController();
	const options = {
		signal: AbortSignal.any([input.signal, responseLimit.signal]),
		timeout: input.timeoutMs,
	};
	const prior = input.modernOnly
		? FIRST_PARTY_MODERN
		: rememberedEra(eraKey(input.url));
	let client = newClient();
	try {
		try {
			await client.connect(upstreamTransport(call, responseLimit), {
				...options,
				...(prior ? { prior } : {}),
			});
		} catch (error) {
			if (prior || options.signal.aborted || !isProbeOutage(error)) throw error;
			await client.close().catch(() => {});
			client = newClient();
			await client.connect(upstreamTransport(call, responseLimit), {
				...options,
				prior: { kind: "legacy" },
			});
		}
		const result = await client.callTool(
			{ name: input.profile.operation, arguments: {} },
			{
				...options,
				toolDefinition: {
					name: input.profile.operation,
					inputSchema: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				},
				allowInputRequired: false,
			},
		);
		return await providerIdentityDigest({
			profile: input.profile,
			binding: input.binding,
			secret: input.secret,
			result,
			assertions: input.assertions,
		});
	} catch (error) {
		if (isIdentityProbeRejection(error)) return null;
		logIdentityProbeUnavailable(
			input.url,
			input.profile.operation,
			error,
			input.signal,
		);
		throw new UpstreamIdentityProbeUnavailable({ cause: error });
	} finally {
		await client.close().catch(() => {});
	}
}

async function callUpstreamMcpToolOnce(
	call: UpstreamToolCall,
): Promise<UpstreamToolOutcome> {
	let httpFailure:
		| {
				status: number;
				retryAfterMs?: number;
				wwwAuthenticate?: string | null;
				stage?: GoogleMcpStage;
		  }
		| undefined;
	if (isGoogleMcp(call.url)) {
		const { fetcher } = call;
		call = {
			...call,
			fetcher: async (input, init) => {
				const requestStage = googleMcpStageFromRequestBody(init?.body);
				const response = await fetcher(input, init);
				if (response.status >= 400) {
					const header = response.headers.get("Retry-After");
					const delay =
						header === null
							? NaN
							: /^\d+$/.test(header)
								? Number(header) * 1000
								: Date.parse(header) - Date.now();
					httpFailure = {
						status: response.status,
						wwwAuthenticate: response.headers.get("WWW-Authenticate"),
						...(requestStage ? { stage: requestStage } : {}),
						...(Number.isFinite(delay)
							? { retryAfterMs: Math.max(0, delay) }
							: {}),
					};
				}
				return response;
			},
		};
	}
	const key = eraKey(call.url);
	const responseLimit = new AbortController();
	const requestOptions = {
		signal: AbortSignal.any([call.signal, responseLimit.signal]),
		timeout: call.timeoutMs,
	};
	let stage: "connect" | "call" = "connect";
	let client: Client | undefined;
	try {
		client = await connectUpstreamClient(
			call,
			requestOptions,
			key,
			responseLimit,
		);
		const connected = client;
		stage = "call";
		const modern = connected.getProtocolEra() === "modern";
		const era: UpstreamProtocolEra = modern
			? "modern_2026"
			: "legacy_streamable_2025";
		const meta = modern
			? {
					...call.modernMeta,
					[MCP_CLIENT_CAPABILITIES_META_KEY]: call.clientSupportsTasks
						? {
								...MODERN_CLIENT_CAPABILITIES,
								// Declare the Tasks extension toward the upstream only when
								// the downstream caller opted in — a conformant upstream
								// must not emit CreateTaskResult to a caller that cannot
								// poll it.
								extensions: { [MCP_TASKS_EXTENSION]: {} },
							}
						: MODERN_CLIENT_CAPABILITIES,
				}
			: call.legacyMeta;
		let toolDefinition: Tool = {
			name: call.toolName,
			inputSchema: (call.toolInputSchema ?? {
				type: "object",
			}) as Tool["inputSchema"],
		};
		const send = async (extra?: Record<string, unknown>) => {
			if (call.identityProbe) {
				const { profile, binding, secret, expectedDigest } = call.identityProbe;
				if (
					!validProviderIdentityProbeProfile(profile) ||
					profile.operation === call.toolName ||
					!/^[0-9a-f]{64}$/.test(expectedDigest)
				)
					throw new IdentityProbeRejected();
				let probeResult: unknown;
				try {
					probeResult = await connected.callTool(
						{ name: profile.operation, arguments: {} },
						{
							...requestOptions,
							toolDefinition: {
								name: profile.operation,
								inputSchema: {
									type: "object",
									properties: {},
									additionalProperties: false,
								},
							},
							allowInputRequired: false,
						},
					);
				} catch {
					throw new IdentityProbeRejected();
				}
				const actual = await providerIdentityDigest({
					profile,
					binding,
					secret,
					result: probeResult,
					assertions: call.identityProbe.assertions,
				});
				if (!actual || !timingSafeEqual(actual, expectedDigest))
					throw new IdentityProbeRejected();
				if (!(await call.identityProbe.revalidate().catch(() => false)))
					throw new IdentityProbeRejected();
			}
			return connected.callTool(
				{
					name: call.toolName,
					arguments: call.args,
					...extra,
					...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}),
				},
				{ ...requestOptions, toolDefinition, allowInputRequired: true },
			) as Promise<Record<string, unknown>>;
		};

		let result: Record<string, unknown>;
		try {
			result = await send();
		} catch (error) {
			// HeaderMismatch: the upstream rejected the call before executing it.
			// Rebuild Mcp-Param-* from its current schema and retry exactly once.
			if (
				!modern ||
				!(error instanceof ProtocolError) ||
				error.code !== HEADER_MISMATCH
			) {
				throw error;
			}
			const denied = await call.reauthorize?.();
			if (denied) return { ok: false, ...denied };
			const listed = await client
				.listTools(undefined, requestOptions)
				.catch(() => undefined);
			const current = listed?.tools.find((tool) => tool.name === call.toolName);
			if (!current?.inputSchema) throw error;
			toolDefinition = {
				name: call.toolName,
				inputSchema: current.inputSchema,
			};
			result = await send();
		}

		// input_required: the upstream halted for caller input and executed
		// nothing. Resolve deterministically and retry echoing inputResponses
		// and the opaque requestState; when the filler declines or a round
		// fails, the caller surfaces the last input_required result.
		let inputRequired = modern ? readInputRequiredResult(result) : null;
		for (
			let round = 0;
			round < MAX_INPUT_ROUNDS && inputRequired?.inputRequests;
			round++
		) {
			const inputResponses = resolveInputRequestsDeterministic(
				inputRequired.inputRequests,
			);
			if (!inputResponses) break;
			const denied = await call.reauthorize?.();
			if (denied) return { ok: false, ...denied };
			try {
				result = await send({
					inputResponses,
					...(inputRequired.requestState !== undefined
						? { requestState: inputRequired.requestState }
						: {}),
				});
			} catch (error) {
				if (
					error instanceof ProtocolError ||
					error instanceof IdentityProbeRejected
				)
					throw error;
				break;
			}
			inputRequired = readInputRequiredResult(result);
		}
		responseLimit.signal.throwIfAborted();
		if (isGoogleMcp(call.url) && result.isError) {
			const failure = googleProviderFailure(
				result.structuredContent ?? {
					data: Array.isArray(result.content)
						? result.content.find(
								(part: { type?: string; text?: string }) =>
									part.type === "text",
							)?.text
						: undefined,
				},
				call.readOnly === true,
				{ stage: "call" },
			);
			logGoogleMcpFailure(call.url, call.toolName, failure, "call");
			return {
				ok: false,
				...failure,
			};
		}
		return { ok: true, era, result };
	} catch (error) {
		const limitError: unknown = responseLimit.signal.reason;
		if (limitError instanceof ResponseTooLargeError)
			return { ok: false, status: 502, error: limitError.message };
		if (error instanceof IdentityProbeRejected)
			return {
				ok: false,
				status: 403,
				error: "Provider identity could not be verified for this operation",
			};
		// A JSON-RPC error answering tools/call says nothing about the era.
		if (stage === "connect" || !(error instanceof ProtocolError)) {
			upstreamEras.delete(key);
		}
		if (
			isGoogleMcp(call.url) &&
			!call.signal.aborted &&
			!(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
		) {
			const failure = googleProviderFailure(
				error instanceof SdkHttpError
					? { status: error.status, data: error.data?.text }
					: error instanceof ProtocolError
						? { code: error.code, data: error.data }
						: httpFailure,
				call.readOnly === true,
				{
					stage: httpFailure?.stage ?? stage,
					wwwAuthenticate: httpFailure?.wwwAuthenticate,
				},
			);
			logGoogleMcpFailure(call.url, call.toolName, failure, stage);
			return {
				ok: false,
				...failure,
				retryAfterMs: httpFailure?.retryAfterMs,
			};
		}
		return upstreamFailure(stage, error, call);
	} finally {
		await client?.close().catch(() => {});
	}
}

function upstreamFailure(
	stage: "connect" | "call",
	error: unknown,
	call: UpstreamCallTarget & { timeoutMs: number },
): UpstreamToolOutcome & { ok: false } {
	if (
		call.signal.aborted ||
		(error instanceof Error && error.name === "AbortError") ||
		(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
	) {
		return {
			ok: false,
			status: 408,
			error: `Upstream MCP server timed out after ${call.timeoutMs}ms`,
		};
	}
	if (error instanceof UnsupportedProtocolVersionError) {
		return {
			ok: false,
			status: 502,
			error: `Upstream MCP server offers no supported protocol revision: ${error.message}`,
		};
	}
	if (error instanceof SdkHttpError) {
		const text = error.data?.text;
		const detail = typeof text === "string" ? text.slice(0, 500) : "";
		return {
			ok: false,
			status: error.status,
			error:
				stage === "connect"
					? `Upstream MCP handshake returned ${error.status}: ${detail || error.message}`
					: `Upstream MCP server returned ${error.status}: ${detail}`,
		};
	}
	if (error instanceof ProtocolError) {
		return {
			ok: false,
			// An unresolved HeaderMismatch is the upstream's 400, not a relay fault.
			status: error.code === HEADER_MISMATCH ? 400 : 502,
			error:
				stage === "connect"
					? `Upstream MCP handshake failed: ${error.message}`
					: error.message || "Upstream MCP server returned an error",
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	return { ok: false, status: 502, error: `MCP proxy failed: ${message}` };
}

// =============================================================================
// UPSTREAM MCP TASKS
// A `tools/call` may answer with CreateTaskResult instead of a result. The
// caller polls the gateway's task id; each poll is proxied to the upstream
// under a freshly re-resolved credential (see ./upstream-task).
// =============================================================================

export interface UpstreamTaskCall {
	url: string;
	fetcher: typeof globalThis.fetch;
	headers: Record<string, string>;
	/** First-party binding that always serves the modern revision. */
	modernOnly: boolean;
	signal: AbortSignal;
	timeoutMs: number;
}

export type UpstreamTaskMethod = "tasks/get" | "tasks/update" | "tasks/cancel";

export type UpstreamTaskOutcome =
	| {
			ok: true;
			era: UpstreamProtocolEra;
			/** Raw task result; dialects are mapped by the caller. */
			result: Record<string, unknown>;
	  }
	| {
			ok: false;
			status: number;
			error: string;
			/** Upstream JSON-RPC error code, when one was returned. */
			errorCode?: number;
			errorData?: unknown;
	  };

// Task state arrives in more than one dialect (the 2025-11-25 wire vocabulary
// and the Tedix tasks/get envelope), so accept any object and map fields at
// the caller.
const LOOSE_RESULT_SCHEMA = z.looseObject({});

/**
 * One proxied `tasks/get|update|cancel` against an upstream MCP server, on a
 * freshly negotiated connection through the same era machinery as
 * `tools/call`. The Tasks extension is declared in client capabilities so the
 * upstream treats the poll as task-aware.
 */
export async function callUpstreamMcpTask(
	call: UpstreamTaskCall,
	method: UpstreamTaskMethod,
	params: Record<string, unknown>,
): Promise<UpstreamTaskOutcome> {
	const key = eraKey(call.url);
	const responseLimit = new AbortController();
	const requestOptions = {
		signal: AbortSignal.any([call.signal, responseLimit.signal]),
		timeout: call.timeoutMs,
	};
	let client: Client | undefined;
	try {
		client = await connectUpstreamClient(
			call,
			requestOptions,
			key,
			responseLimit,
		);
		const era: UpstreamProtocolEra =
			client.getProtocolEra() === "modern"
				? "modern_2026"
				: "legacy_streamable_2025";
		const existingMeta =
			params._meta && typeof params._meta === "object"
				? (params._meta as Record<string, unknown>)
				: {};
		const result = (await client.request(
			{
				method,
				params: {
					...params,
					_meta: {
						...existingMeta,
						[MCP_CLIENT_CAPABILITIES_META_KEY]: {
							extensions: { [MCP_TASKS_EXTENSION]: {} },
						},
					},
				},
			},
			LOOSE_RESULT_SCHEMA,
			requestOptions,
		)) as Record<string, unknown>;
		responseLimit.signal.throwIfAborted();
		return { ok: true, era, result };
	} catch (error) {
		const limitError: unknown = responseLimit.signal.reason;
		if (limitError instanceof ResponseTooLargeError)
			return { ok: false, status: 502, error: limitError.message };
		// A JSON-RPC error answering tasks/* says nothing about the era.
		if (!(error instanceof ProtocolError)) upstreamEras.delete(key);
		if (error instanceof ProtocolError) {
			return {
				ok: false,
				status: 502,
				error: error.message || "Upstream MCP task request failed",
				errorCode: error.code,
				errorData: error.data,
			};
		}
		const failure = upstreamFailure("call", error, call);
		return { ok: false, status: failure.status, error: failure.error };
	} finally {
		await client?.close().catch(() => {});
	}
}
