import type {
	JSONRPCMessage,
	MessageExtraInfo,
	Transport,
	TransportSendOptions,
} from "@modelcontextprotocol/server";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_TASKS_EXTENSION,
	MCP_MODERN_PROTOCOL_VERSION as MODERN_PROTOCOL_VERSION,
} from "./protocol";
import type { McpTaskHandlers } from "./tasks";
import type {
	PendingExchange,
	StatelessMcpTransportContext,
} from "./transport-internal";
import {
	DEFAULT_MCP_CACHE_HINT,
	type McpCompletionHandler,
	type McpDiscoverOptions,
	type McpDirectoryReadHandler,
	type McpResultCacheHint,
	type McpResultTransform,
	type TransportOptions,
} from "./transport-options";
import {
	handlePost,
	retireExchange,
	sendTransportMessage,
	settleFirst,
} from "./transport-post";
import { corsHeaders, rpcError, type CorsOptions } from "./transport-protocol";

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
	"resources/directory/read",
	// SEP-2640: both discovery methods carry CacheableResult attributes.
	"skills/list",
	"skills/get",
]);

/** Both stateless engines use the same non-POST responses. */
export function nonPostResponse(
	request: Request,
	cors: CorsOptions | undefined,
): Response | undefined {
	switch (request.method) {
		case "OPTIONS":
			return new Response(null, {
				status: 200,
				headers: corsHeaders(cors, true),
			});
		case "POST":
			return undefined;
		case "GET":
			return rpcError(
				405,
				-32_601,
				"Method not found: GET is not supported by Tedix stateless MCP transport",
				cors,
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
				cors,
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
 * Stateless Web-native MCP Streamable HTTP transport.
 *
 * Implements the SDK `Transport` interface in auto-response mode. Ordinary
 * requests resolve as JSON; a request-related notification promotes that POST
 * to SSE and the stream closes after the final JSON-RPC response.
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

	async handleRequest(request: Request): Promise<Response> {
		return (
			nonPostResponse(request, this.cors) ?? handlePost(this.context(), request)
		);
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
