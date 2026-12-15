/**
 * @tedix/mcp — Web-native stateless MCP transport
 *
 * `mountMcp()` dispatches between TWO engines on the SHAPE of the mount
 * options (a structural decision fixed at each call site, not a flag):
 *
 * - **Simple mounts** — callers that configure none of Tedix's non-spec
 *   extensions (see {@link requiresLegacyMcpTransport}) — are served by the
 *   official SDK's `createMcpHandler` engine (`legacy: 'stateless'`,
 *   `responseMode: 'auto'`). The SDK owns era classification, the SEP-2243
 *   header ladder, inbound `Mcp-Param-*` validation, MRTR, and SSE promotion
 *   on mid-call notifications.
 * - **Extension mounts** — anything configuring `taskHandlers`,
 *   `completionHandler`, `directoryReadHandler`, `resultTransform`,
 *   `cacheHints`, `requiredClientExtensions`, or an explicit
 *   `toolSchemaLookup` — use the hand-rolled {@link StatelessMcpTransport}
 *   below (the SDK Transport-interface shim Tedix owns). Related mid-call
 *   notifications promote only their originating POST to request-scoped SSE.
 *
 * The hand-rolled engine is STATELESS. It does not implement:
 * - Session IDs / `mcp-session-id` header / session validation
 * - Event store / SSE replay / `Last-Event-ID` resumption
 * - Server-initiated notifications on a standalone SSE stream
 * - Persistent state (storage)
 *
 * If any of those are needed in the future, expand the transport — do NOT
 * reach for `agents/mcp::WorkerTransport` again. Keep the primitive ours.
 *
 * Wire protocol parity is asserted in `apps/mcp/src/mcp/transport.test.ts`.
 */
import type {
	JSONRPCMessage,
	JSONRPCRequest,
	MessageExtraInfo,
	McpServer as SdkMcpServer,
	Transport,
	TransportSendOptions,
} from "@modelcontextprotocol/server";
import {
	createMcpHandler,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/server";
import {
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_TASKS_EXTENSION,
	MCP_MODERN_PROTOCOL_VERSION as MODERN_PROTOCOL_VERSION,
} from "./protocol";
import type { McpTaskHandlers } from "./tasks";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	corsHeaders,
	rpcError,
	requestBodyTooLargeResponse,
	readBoundedRequestBody,
	type CorsOptions,
} from "./transport-protocol";
import {
	handlePost,
	retireExchange,
	sendTransportMessage,
	settleFirst,
} from "./transport-post";
import type {
	PendingExchange,
	StatelessMcpTransportContext,
} from "./transport-internal";

const DIRECTORY_READ_METHOD = "resources/directory/read";
/**
 * 2026-07-28 long-lived subscription stream (replaces HTTP GET +
 * `resources/subscribe`). Our transport is deliberately stateless, so this is
 * rejected rather than served — see {@link StatelessMcpTransport.handleSubscriptionsListen}.
 */
const SUBSCRIPTIONS_LISTEN_METHOD = "subscriptions/listen";

/**
 * Response-inactivity backstop for a dispatched request. Slow handlers can
 * outlive it; expiry does not cancel execution or establish its outcome.
 * Request-related notifications renew this timer. Overridable for tests.
 */
const UNANSWERED_REQUEST_TIMEOUT_MS = 45_000;

const CACHEABLE_MCP_METHODS = new Set([
	"server/discover",
	"tools/list",
	"prompts/list",
	"resources/list",
	"resources/templates/list",
	"resources/read",
	DIRECTORY_READ_METHOD,
	// SEP-2640: both discovery methods carry CacheableResult attributes.
	"skills/list",
	"skills/get",
]);

// =============================================================================
// TRANSPORT
// =============================================================================

export interface McpResultCacheHint {
	ttlMs: number;
	cacheScope: "private" | "public";
}

export const DEFAULT_MCP_CACHE_HINT: McpResultCacheHint = {
	ttlMs: 60_000,
	cacheScope: "private",
};

/**
 * SEP-2549 result-level hint marker. A handler that wants a per-RESULT
 * `ttlMs`/`cacheScope` different from the per-method default attaches a
 * (partial) {@link McpResultCacheHint} under `_meta["tedix/cacheHint"]`.
 * `decorateResponse` consumes (strips) the marker and emits its valid fields
 * in place of the method hint's, per field.
 *
 * The marker rides `_meta` rather than top-level result fields because the
 * SDK's 2026-07-28 encode seam zero-fills `ttlMs`/`cacheScope` on cacheable
 * results before this transport sees them — a top-level field cannot
 * distinguish a handler-authored value from that fill.
 */

export interface McpDiscoverOptions {
	serverInfo?: { name: string; version: string };
	capabilities?: Record<string, unknown>;
	instructions?: string;
	supportedVersions?: string[];
}

export type McpResultTransform = (input: {
	request: JSONRPCRequest;
	response: JSONRPCMessage;
}) => JSONRPCMessage;

/**
 * 2026-07-28 `completion/complete` (autocomplete). The server resolves
 * suggestions for a prompt-argument or resource-URI-template variable.
 */
export type McpCompletionRef =
	| {
			type: "ref/prompt";
			name: string;
	  }
	| {
			type: "ref/resource";
			uri: string;
	  };

export interface McpCompletionRequest {
	ref: McpCompletionRef;
	argument: { name: string; value: string };
	/** Prior argument values already resolved in the same completion session. */
	context?: { arguments?: Record<string, string> };
}

export interface McpCompletionResult {
	values: string[];
	total?: number;
	hasMore?: boolean;
}

export type McpCompletionHandler = (
	input: McpCompletionRequest,
) => Promise<McpCompletionResult> | McpCompletionResult;

export interface McpDirectoryReadRequest {
	uri: string;
	cursor?: string;
}

export interface McpDirectoryReadResult {
	resources: Array<Record<string, unknown>>;
	nextCursor?: string;
}

export type McpDirectoryReadHandler = (
	input: McpDirectoryReadRequest,
) => Promise<McpDirectoryReadResult> | McpDirectoryReadResult;

interface TransportOptions {
	cors?: CorsOptions;
	/**
	 * Backstop for a dispatched request the server never answers. Tests inject a
	 * short value; production uses {@link UNANSWERED_REQUEST_TIMEOUT_MS}.
	 */
	unansweredTimeoutMs?: number;
	/** Trusted execution budget for this exact tool; never shortens the default backstop. */
	toolResponseTimeoutMs?: (
		toolName: string,
		args?: Record<string, unknown>,
	) => number | undefined;
	cacheHints?: Record<string, McpResultCacheHint>;
	discover?: McpDiscoverOptions;
	resultTransform?: McpResultTransform;
	taskHandlers?: McpTaskHandlers;
	/**
	 * 2026-07-28 autocomplete. When mounted, the transport answers
	 * `completion/complete` and advertises the `completions` capability in
	 * `server/discover`.
	 */
	completionHandler?: McpCompletionHandler;
	directoryReadHandler?: McpDirectoryReadHandler;
	/**
	 * 2026-07-28 `-32021`. Client extensions a modern request MUST declare under
	 * `_meta.io.modelcontextprotocol/clientCapabilities.extensions`. A modern
	 * request missing any of these is rejected with
	 * `MissingRequiredClientCapability` (HTTP 400).
	 */
	requiredClientExtensions?: string[];
	/**
	 * SEP-2243 inbound `Mcp-Param-*` validation. Resolves a tool's JSON-Schema
	 * `inputSchema` (`McpServer.toolInputSchemaJson`) so the transport can
	 * cross-check `x-mcp-header`-bound header values against the request body
	 * before dispatch. `mountMcp()` wires this to the connected server; when
	 * absent (no schema source), inbound `Mcp-Param-*` validation is skipped.
	 */
	toolSchemaLookup?: (toolName: string) => Record<string, unknown> | undefined;
}

/**
 * Stateless Web-native MCP Streamable HTTP transport.
 *
 * Implements the SDK `Transport` interface in auto-response mode. Ordinary
 * requests resolve as JSON; a request-related notification promotes that POST
 * to SSE and the stream closes after the final JSON-RPC response.
 */
/**
 * Exported for transport-level tests that must construct the transport
 * without an SDK server attached (the never-answered-request guards).
 */
export class StatelessMcpTransport implements Transport {
	// SDK Transport surface
	onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;
	onerror?: (error: Error) => void;
	onclose?: () => void;
	sessionId?: string; // always undefined in stateless mode

	private started = false;
	private readonly cors: CorsOptions | undefined;
	private readonly cacheHints: Record<string, McpResultCacheHint>;
	private readonly unansweredTimeoutMs: number;
	private readonly toolResponseTimeoutMs: TransportOptions["toolResponseTimeoutMs"];
	private readonly discover: McpDiscoverOptions | undefined;
	private readonly resultTransform: McpResultTransform | undefined;
	private readonly taskHandlers: McpTaskHandlers | undefined;
	private readonly completionHandler: McpCompletionHandler | undefined;
	private readonly directoryReadHandler: McpDirectoryReadHandler | undefined;
	private readonly requiredClientExtensions: string[];
	private readonly toolSchemaLookup:
		| ((toolName: string) => Record<string, unknown> | undefined)
		| undefined;
	/** Request id → one live, request-scoped POST exchange. */
	private readonly pending = new Map<string | number, PendingExchange>();

	private context(): StatelessMcpTransportContext {
		return this as unknown as StatelessMcpTransportContext;
	}

	constructor(options: TransportOptions = {}) {
		this.cors = options.cors;
		this.cacheHints = {
			...Object.fromEntries(
				[...CACHEABLE_MCP_METHODS].map((method) => [
					method,
					DEFAULT_MCP_CACHE_HINT,
				]),
			),
			...options.cacheHints,
		};
		this.discover = options.discover;
		this.unansweredTimeoutMs =
			options.unansweredTimeoutMs ?? UNANSWERED_REQUEST_TIMEOUT_MS;
		this.toolResponseTimeoutMs = options.toolResponseTimeoutMs;
		this.resultTransform = options.resultTransform;
		this.taskHandlers = options.taskHandlers;
		this.completionHandler = options.completionHandler;
		this.directoryReadHandler = options.directoryReadHandler;
		this.requiredClientExtensions = options.requiredClientExtensions ?? [];
		this.toolSchemaLookup = options.toolSchemaLookup;
	}

	async start(): Promise<void> {
		if (this.started) throw new Error("Transport already started");
		this.started = true;
	}

	async close(): Promise<void> {
		for (const [id, exchange] of this.pending) {
			retireExchange(this.context(), id, exchange);
			exchange.disconnect.abort();
			settleFirst(exchange, "cancelled");
			try {
				exchange.controller?.close();
			} catch {
				// The client may already have cancelled the response stream.
			}
		}
		this.onclose?.();
	}
	async send(
		message: JSONRPCMessage,
		options?: TransportSendOptions,
	): Promise<void> {
		return sendTransportMessage(this.context(), message, options);
	}

	// =========================================================================
	// HTTP ENTRYPOINT
	// =========================================================================

	async handleRequest(request: Request): Promise<Response> {
		switch (request.method) {
			case "OPTIONS":
				return new Response(null, {
					status: 200,
					headers: corsHeaders(this.cors, true),
				});
			case "POST":
				return handlePost(this.context(), request);
			case "GET":
				return rpcError(
					405,
					-32_601,
					"Method not found: GET is not supported by Tedix stateless MCP transport",
					this.cors,
				);
			case "DELETE":
				// MCP 2026-07-28 (`basic/transports`): "HTTP GET or DELETE to the MCP
				// endpoint: respond with 405 Method Not Allowed." There is no session
				// to terminate under stateless transport, so DELETE has no meaning —
				// answering 200 told a client a teardown succeeded that never existed.
				return rpcError(
					405,
					-32_601,
					"Method not found: DELETE is not supported by Tedix stateless MCP transport",
					this.cors,
				);
			default:
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						error: { code: -32_000, message: "Method not allowed." },
						id: null,
					}),
					{
						status: 405,
						headers: {
							Allow: "POST, OPTIONS",
							"Content-Type": "application/json",
						},
					},
				);
		}
	}
	/**
	 * Versions advertised via `server/discover` and accepted on the
	 * `MCP-Protocol-Version` header. The modern revision is prepended (preferred)
	 * additively in front of the SDK's legacy versions so modern callers can
	 * negotiate `2026-07-28` while legacy hosts keep their negotiated version.
	 */
	private supportedVersions(): string[] {
		const base =
			this.discover?.supportedVersions ?? SUPPORTED_PROTOCOL_VERSIONS;
		return base.includes(MODERN_PROTOCOL_VERSION)
			? base
			: [MODERN_PROTOCOL_VERSION, ...base];
	}

	private discoveryCapabilities(): Record<string, unknown> {
		const capabilities = { ...this.discover?.capabilities };

		// 2026-07-28 autocomplete: advertise `completions` only when a handler is
		// mounted, mirroring the SDK's capability-gating for prompts/resources.
		if (this.completionHandler && !("completions" in capabilities)) {
			capabilities.completions = {};
		}

		if (!this.taskHandlers) return capabilities;

		const extensions = isRecord(capabilities.extensions)
			? { ...capabilities.extensions }
			: {};
		extensions[MCP_TASKS_EXTENSION] = {};
		capabilities.extensions = extensions;
		return capabilities;
	}
}

// =============================================================================
// PUBLIC API
// =============================================================================

export interface MountMcpOptions {
	/** Trusted per-tool budget for the custom transport backstop; SDK mounts have no such timer. */
	toolResponseTimeoutMs?: (
		toolName: string,
		args?: Record<string, unknown>,
	) => number | undefined;
	/**
	 * Path the handler answers on. Defaults to "/mcp". Pass `null` to skip
	 * the path check (caller already routed).
	 */
	route?: string | null;
	cors?: CorsOptions;
	cacheHints?: Record<string, McpResultCacheHint>;
	discover?: McpDiscoverOptions;
	resultTransform?: McpResultTransform;
	taskHandlers?: McpTaskHandlers;
	completionHandler?: McpCompletionHandler;
	directoryReadHandler?: McpDirectoryReadHandler;
	requiredClientExtensions?: string[];
	/**
	 * SEP-2243 inbound `Mcp-Param-*` validation source. Defaults to the mounted
	 * server's `toolInputSchemaJson`; pass `null` to disable inbound validation
	 * (e.g. a proxy that forwards `tools/call` to an upstream whose schemas this
	 * server does not hold).
	 */
	toolSchemaLookup?:
		| ((toolName: string) => Record<string, unknown> | undefined)
		| null;
}

/**
 * Engine-dispatch predicate for {@link mountMcp}: does this mount configure
 * any of Tedix's NON-SPEC extensions, forcing the hand-rolled
 * {@link StatelessMcpTransport}?
 *
 * A mount that configures none of these (only `route`/`cors`/`discover`) is a
 * "simple mount" and is served permanently through the official SDK's
 * `createMcpHandler` engine. This is dispatch on the SHAPE of the options —
 * fixed structurally at each call site — not a runtime flag.
 *
 * `toolSchemaLookup` counts as extension-shaped only when the caller supplies
 * it explicitly (a custom source, or `null` to disable inbound validation):
 * the SDK engine already performs SEP-2243 inbound `Mcp-Param-*` validation
 * against the mounted server's own `toolInputSchemaJson`, which is exactly
 * this transport's default.
 */
export function requiresLegacyMcpTransport(options: MountMcpOptions): boolean {
	return (
		options.taskHandlers !== undefined ||
		options.completionHandler !== undefined ||
		options.directoryReadHandler !== undefined ||
		options.resultTransform !== undefined ||
		options.cacheHints !== undefined ||
		options.requiredClientExtensions !== undefined ||
		options.toolSchemaLookup !== undefined
	);
}

/**
 * Whether this POST carries a single JSON-RPC message that Tedix answers
 * before the SDK engine: `server/discover` or `subscriptions/listen`.
 */
async function classifyTransportOwnedPost(
	request: Request,
): Promise<"discover" | "subscriptions-listen" | "other" | "too-large"> {
	try {
		const body = await readBoundedRequestBody(request.clone());
		if (body.tooLarge) return "too-large";
		const raw: unknown = JSON.parse(body.text);
		if (!isRecord(raw)) return "other";
		if (raw.method === "server/discover") return "discover";
		if (raw.method === SUBSCRIPTIONS_LISTEN_METHOD) {
			return "subscriptions-listen";
		}
		return "other";
	} catch {
		return "other";
	}
}

/**
 * Serve a simple mount through the official SDK's `createMcpHandler` engine.
 *
 * The SDK owns the whole JSON-RPC pipeline for POSTs: era classification
 * (modern envelope vs 2025-era stateless fallback), the SEP-2243 header
 * ladder, inbound `Mcp-Param-*` validation against the server's own
 * `toolInputSchemaJson`, era binding (its own `setNegotiatedProtocolVersion`
 * — the legacy path's `_negotiatedProtocolVersion` reach-around is
 * unnecessary here), and `responseMode: 'auto'` SSE promotion when a handler
 * emits a mid-call notification.
 *
 * Tedix keeps ownership of three edges the SDK does not cover:
 *
 * - Non-POST method semantics (OPTIONS preflight, DELETE 200, GET 405) —
 *   byte-parity with the hand-rolled transport.
 * - `server/discover` when the mount configures `discover`: the discover
 *   advertisement is mount-option-authored (serverInfo/capabilities/
 *   supported-version list exactly as the caller declared them), so those
 *   POSTs are answered by a {@link StatelessMcpTransport} instance — the same
 *   code path, validation ladder included, that extension mounts use. The
 *   transport special-cases discover before any server dispatch, so no
 *   `server.connect()` is involved.
 * - `subscriptions/listen`, answered the same way with the stateless
 *   `-32601` rejection. SDK 2.2.0 closes a listen stream only when NO
 *   requested notification type is honored, and `McpServer` advertises
 *   `tools.listChanged`, so the SDK would hold an SSE stream open forever on
 *   a per-request event bus nothing publishes to.
 * - Response envelope headers: CORS + `Cache-Control: private, no-store`
 *   (never let the Workers Cache edge tier store JSON-RPC results across
 *   callers/orgs — see the matching note in `handlePost`).
 */
async function serveSimpleMountViaSdk(
	server: SdkMcpServer,
	request: Request,
	options: MountMcpOptions,
): Promise<Response> {
	switch (request.method) {
		case "OPTIONS":
			return new Response(null, {
				status: 200,
				headers: corsHeaders(options.cors, true),
			});
		case "DELETE":
			// 405 per MCP 2026-07-28 `basic/transports`; byte-parity with the
			// hand-rolled engine above, which is the stated invariant for these two.
			return rpcError(
				405,
				-32_601,
				"Method not found: DELETE is not supported by Tedix stateless MCP transport",
				options.cors,
			);
		case "GET":
			return rpcError(
				405,
				-32_601,
				"Method not found: GET is not supported by Tedix stateless MCP transport",
				options.cors,
			);
		case "POST":
			break;
		default:
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					error: { code: -32_000, message: "Method not allowed." },
					id: null,
				}),
				{
					status: 405,
					headers: {
						Allow: "POST, OPTIONS",
						"Content-Type": "application/json",
					},
				},
			);
	}

	const classification = await classifyTransportOwnedPost(request);
	if (classification === "too-large") {
		return requestBodyTooLargeResponse(options.cors);
	}
	if (
		classification === "subscriptions-listen" ||
		(classification === "discover" && options.discover)
	) {
		const transport = new StatelessMcpTransport({
			cors: options.cors,
			discover: options.discover,
		});
		return transport.handleRequest(request);
	}

	// Per-request handler over the caller's per-request server: `mountMcp()`'s
	// contract is a fresh `McpServer` per request, so an adapter closure
	// returning the already-built instance satisfies the factory (each leg of
	// the entry invokes it at most once per exchange).
	const handler = createMcpHandler(() => server, {
		legacy: "stateless",
		responseMode: "auto",
		onerror: (error) => {
			console.error("[mcp-transport] createMcpHandler:", error);
		},
	});
	const response = await handler.fetch(request);
	// Re-wrap (streams pass through) to stamp the Tedix envelope headers.
	const headers = new Headers(response.headers);
	headers.set("Cache-Control", "private, no-store");
	for (const [name, value] of Object.entries(
		corsHeaders(options.cors, false),
	)) {
		headers.set(name, value);
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/**
 * Mount an `McpServer` against an incoming Web `Request`. Returns a `Response`.
 *
 * Dispatches on the SHAPE of the options ({@link requiresLegacyMcpTransport}):
 * simple mounts are served by the official SDK's `createMcpHandler` engine;
 * extension mounts connect the SDK's own `server.connect(transport)` to the
 * hand-rolled single-exchange stateless transport. Callers already build a
 * fresh `McpServer` per request, so both engines are per-request.
 *
 * @example
 * ```ts
 * import { mountMcp } from "@tedix/mcp-shared/transport";
 *
 * const server = createMcpServer({ name: "tedix", version: "1.0.0" });
 * // ...register tools...
 * return mountMcp(server, request, { cors: { origin: "https://chat.openai.com" } });
 * ```
 */
export async function mountMcp(
	server: SdkMcpServer,
	request: Request,
	options: MountMcpOptions = {},
): Promise<Response> {
	const route = options.route === null ? null : (options.route ?? "/mcp");
	if (route !== null) {
		const url = new URL(request.url);
		if (url.pathname !== route) {
			return new Response("Not Found", { status: 404 });
		}
	}

	if (!requiresLegacyMcpTransport(options)) {
		return serveSimpleMountViaSdk(server, request, options);
	}

	// Default the SEP-2243 inbound schema source to the mounted server itself.
	// `null` disables it (proxy surfaces that don't hold the upstream schema);
	// an explicit function overrides it.
	const toolSchemaLookup =
		options.toolSchemaLookup === null
			? undefined
			: (options.toolSchemaLookup ??
				((toolName: string) => server.toolInputSchemaJson(toolName)));

	const transport = new StatelessMcpTransport({
		cors: options.cors,
		toolResponseTimeoutMs: options.toolResponseTimeoutMs,
		cacheHints: options.cacheHints,
		discover: options.discover,
		resultTransform: options.resultTransform,
		taskHandlers: options.taskHandlers,
		completionHandler: options.completionHandler,
		directoryReadHandler: options.directoryReadHandler,
		requiredClientExtensions: options.requiredClientExtensions,
		toolSchemaLookup,
	});

	await server.connect(transport);

	// Bind the SDK server instance to the 2026-07-28 wire era when the caller
	// declares it. The SDK's era is per-Protocol-instance state it only sets on
	// its own serving entries (`createMcpHandler`) or a legacy `initialize`; a
	// plain `server.connect(transport)` leaves the instance on the legacy
	// codec, which (a) routes native `inputRequired()` handler returns into the
	// legacy interactive shim — server→client requests this stateless transport
	// can never deliver — and (b) keeps removed 2025 methods answerable.
	// Callers build a fresh `McpServer` per request (stateless invariant), so
	// this is request-scoped, and legacy/unscoped requests stay untouched.
	// `_negotiatedProtocolVersion` is `protected` on the SDK `Protocol` class
	// with no public setter as of 2.2.0; the conformance suite
	// (`packages/mcp-shared/conformance`, MRTR + removed-method scenarios) pins this
	// seam and fails loudly if an SDK bump renames the field.
	if (
		request.headers.get(MCP_PROTOCOL_VERSION_HEADER)?.trim() ===
		MODERN_PROTOCOL_VERSION
	) {
		(
			server.server as unknown as { _negotiatedProtocolVersion?: string }
		)._negotiatedProtocolVersion = MODERN_PROTOCOL_VERSION;
	}

	return transport.handleRequest(request);
}
