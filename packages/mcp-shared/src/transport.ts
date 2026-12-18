import {
	createMcpHandler,
	type McpServer as SdkMcpServer,
} from "@modelcontextprotocol/server";
import {
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_MODERN_PROTOCOL_VERSION as MODERN_PROTOCOL_VERSION,
} from "./protocol";
import {
	classifyTransportOwnedPost,
	requestBodyTooLargeResponse,
} from "./transport-body";
import { nonPostResponse, StatelessMcpTransport } from "./transport-lifecycle";
import type { TransportOptions } from "./transport-options";
import { corsHeaders } from "./transport-protocol";

export interface MountMcpOptions extends Omit<
	TransportOptions,
	"unansweredTimeoutMs" | "toolSchemaLookup"
> {
	/**
	 * Path the handler answers on. Defaults to "/mcp". Pass `null` to skip
	 * the path check (caller already routed).
	 */
	route?: string | null;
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
 * Tedix keeps ownership of these edges the SDK does not cover:
 *
 * - Non-POST method semantics (OPTIONS preflight, GET/DELETE 405) —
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
	const earlyResponse = nonPostResponse(request, options.cors);
	if (earlyResponse) return earlyResponse;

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
