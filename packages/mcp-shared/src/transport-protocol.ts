import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { decodeMcpHeaderValue } from "./mcp-param-headers";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_METHOD_HEADER,
	MCP_NAME_HEADER,
	MCP_NAME_IF_PRESENT_METHODS,
	MCP_NAME_REQUIRED_METHODS,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_MODERN_PROTOCOL_VERSION as MODERN_PROTOCOL_VERSION,
	mcpRequestTargetName,
} from "./protocol";

/**
 * Spec error codes from the finalized 2026-07-28 schema + Streamable HTTP transport.
 * These live in the MCP-reserved server-error range; do not reuse legacy draft
 * values (-32001/-32003/-32004) for modern transport rejections.
 */
export const ERR_HEADER_MISMATCH = -32_020;
export const ERR_MISSING_REQUIRED_CLIENT_CAPABILITY = -32_021;
export const ERR_UNSUPPORTED_PROTOCOL_VERSION = -32_022;
/**
 * Bounded read for the hand-rolled transport path. Simple mounts delegate body
 * parsing to the official SDK; extension-shaped mounts must enforce the same
 * 4 MiB ceiling before JSON parsing or dispatch.
 */
export async function readBoundedRequestBody(
	request: Pick<Request, "headers" | "body">,
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
	if (
		Number(request.headers.get("content-length")) > MCP_REQUEST_BODY_MAX_BYTES
	) {
		return { tooLarge: true };
	}
	if (!request.body) return { tooLarge: false, text: "" };
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let received = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			received += value.byteLength;
			if (received > MCP_REQUEST_BODY_MAX_BYTES) {
				// Cancelling a cloned (teed) branch can wait for the original
				// body, which remains unread until routing finishes.
				void reader.cancel().catch(() => {});
				return { tooLarge: true };
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	return { tooLarge: false, text: text + decoder.decode() };
}

/**
 * Parse a clone of the request body as JSON through the bounded reader. Throws
 * when the body is too large or not valid JSON, like `request.json()` does for
 * a malformed body.
 */
export async function readBoundedJson(request: Request): Promise<unknown> {
	const body = await readBoundedRequestBody(request.clone());
	if (body.tooLarge) throw new Error("MCP request body too large");
	return JSON.parse(body.text);
}

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
	MODERN_PROTOCOL_VERSION,
	...SUPPORTED_PROTOCOL_VERSIONS,
];

/** Allow headerless legacy initialization; the transport validates each wire era. */
export function enforceSupportedMcpProtocol(request: Request): Response | null {
	if (request.method !== "POST") return null;
	const version = request.headers.get(MCP_PROTOCOL_VERSION_HEADER);
	if (version === null || MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(version))
		return null;
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: null,
			error: {
				code: ERR_UNSUPPORTED_PROTOCOL_VERSION,
				message: "Unsupported MCP protocol version",
				data: {
					supported: MCP_SUPPORTED_PROTOCOL_VERSIONS,
					requested: version,
				},
			},
		}),
		{ status: 400, headers: { "Content-Type": "application/json" } },
	);
}

// =============================================================================
// CORS
// =============================================================================

export interface CorsOptions {
	origin?: string;
	headers?: string;
	methods?: string;
	exposeHeaders?: string;
	maxAge?: number;
}

// Wildcard default with X-API-Key in the header list: intentionally broader
// than @tedix/worker-kit/cors (origin allowlist, MCP_CORS_HEADERS).
const DEFAULT_CORS: Required<CorsOptions> = {
	origin: "*",
	headers:
		"Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-API-Key",
	methods: "GET, POST, DELETE, OPTIONS",
	exposeHeaders: "",
	maxAge: 86_400,
};

export function corsHeaders(
	opts: CorsOptions | undefined,
	forPreflight: boolean,
): Record<string, string> {
	const c = { ...DEFAULT_CORS, ...opts };
	if (forPreflight) {
		return {
			"Access-Control-Allow-Origin": c.origin,
			"Access-Control-Allow-Headers": c.headers,
			"Access-Control-Allow-Methods": c.methods,
			"Access-Control-Max-Age": String(c.maxAge),
		};
	}
	return {
		"Access-Control-Allow-Origin": c.origin,
		"Access-Control-Expose-Headers": c.exposeHeaders,
	};
}

// =============================================================================
// JSON-RPC ERROR ENVELOPES
// =============================================================================

const JSONRPC_ERROR_HEADERS = (cors: CorsOptions | undefined): HeadersInit => ({
	"Content-Type": "application/json",
	...corsHeaders(cors, false),
});

export function rpcError(
	status: number,
	code: number,
	message: string,
	cors: CorsOptions | undefined,
	data?: Record<string, unknown>,
	id: string | number | null = null,
): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			error: { code, message, ...(data ? { data } : {}) },
			id,
		}),
		{
			status,
			headers: {
				...JSONRPC_ERROR_HEADERS(cors),
				...(status === 405 ? { Allow: "POST, OPTIONS" } : {}),
			},
		},
	);
}

export function requestBodyTooLargeResponse(
	cors: CorsOptions | undefined,
): Response {
	return rpcError(
		413,
		-32_000,
		`Payload Too Large: Request body must not exceed ${MCP_REQUEST_BODY_MAX_BYTES} bytes`,
		cors,
	);
}

// =============================================================================
// MODERN (2026-07-28) REQUEST-BINDING HEADER LADDER (SEP-2243)
// =============================================================================

export interface ModernProtocolHeaderViolation {
	code: number;
	message: string;
	data?: Record<string, unknown>;
}

export interface ModernProtocolHeaderCheckInput {
	headers: Pick<Headers, "get">;
	method: string;
	params?: Record<string, unknown>;
	/**
	 * Client extensions (`_meta.clientCapabilities.extensions`) a modern
	 * request MUST declare, e.g. `mountMcp()`'s `requiredClientExtensions`.
	 */
	requiredClientExtensions?: string[];
}

/**
 * Canonical SEP-2243 header-validation ladder for MCP `2026-07-28` request
 * binding. Framework-agnostic and Response-agnostic on purpose: it is shared
 * by {@link StatelessMcpTransport.validateModernRequest} (which validates a
 * parsed SDK `JSONRPCRequest` bound for `mountMcp()`'s McpServer dispatch)
 * and by any fast-path caller that validates a modern request BEFORE
 * `mountMcp()` ever runs — e.g. `apps/mcp/src/index.ts`'s
 * `subscriptions/listen` handling, which is a stateful Durable Object surface
 * outside this stateless transport (see {@link StatelessMcpTransport.handleSubscriptionsListen}).
 * Each caller builds its own JSON-RPC error `Response` from the returned
 * violation, since callers differ in envelope shape (this transport's bare
 * JSON-RPC error vs. a fast path that may need to preserve a single-item
 * batch wrapper).
 *
 * Enforcement is a no-op unless the caller declares the modern revision via
 * `MCP-Protocol-Version`; legacy and unscoped requests pass through
 * untouched. Every modern request, including `server/discover`, binds
 * `Mcp-Method`; `Mcp-Name` remains limited to methods with a named target.
 */
export function validateModernProtocolHeaders(
	input: ModernProtocolHeaderCheckInput,
): ModernProtocolHeaderViolation | null {
	const { headers, method, params = {}, requiredClientExtensions = [] } = input;

	if (
		headers.get(MCP_PROTOCOL_VERSION_HEADER)?.trim() !== MODERN_PROTOCOL_VERSION
	) {
		return null;
	}

	// Removed-method parity (conformance `server-stateless`): `initialize` is
	// gone in 2026-07-28 and must answer method-not-found (`-32601`, HTTP 404)
	// exactly like every other removed 2025 method (ping, logging/setLevel,
	// resources/subscribe, ...), not Invalid Request.
	if (method === "initialize") {
		return {
			code: -32_601,
			message:
				"Method not found: the initialize handshake is removed in MCP 2026-07-28; use server/discover",
		};
	}

	const isDiscover = method === "server/discover";
	const methodHeader = headers.get(MCP_METHOD_HEADER)?.trim() ?? null;
	if (methodHeader !== method) {
		return {
			code: ERR_HEADER_MISMATCH,
			message: "Header mismatch: Mcp-Method must equal the request method",
			data: {
				header: MCP_METHOD_HEADER,
				expected: method,
				received: methodHeader,
			},
		};
	}

	if (!isDiscover && MCP_NAME_REQUIRED_METHODS.has(method)) {
		const rawNameHeader = headers.get(MCP_NAME_HEADER);
		const nameHeader = rawNameHeader?.trim() ?? null;
		// SEP-2663-Final vs current SDK v2 core transport: it never sends
		// Mcp-Name for tasks/* or resources/directory/read, so those methods are
		// validate-only-if-present (see MCP_NAME_IF_PRESENT_METHODS). Tedix keeps
		// sending the header outbound for all name-bound methods.
		if (nameHeader !== null || !MCP_NAME_IF_PRESENT_METHODS.has(method)) {
			const target = mcpRequestTargetName(method, params);
			// The spec requires decoding the `=?base64?…?=` sentinel form before
			// the header ↔ body comparison.
			const decoded =
				nameHeader === null ? null : decodeMcpHeaderValue(nameHeader);
			if (typeof target !== "string" || decoded !== target) {
				return {
					code: ERR_HEADER_MISMATCH,
					message: "Header mismatch: Mcp-Name must equal the request target",
					data: {
						header: MCP_NAME_HEADER,
						expected: typeof target === "string" ? target : null,
						received: rawNameHeader,
					},
				};
			}
		}
	}

	// Missing `_meta` envelope fields are Invalid Params (`-32602`, HTTP 400)
	// per the conformance checks and SDK v2's `createMcpHandler`; a
	// present-but-different `_meta` protocol version is a header ↔ body
	// disagreement and stays HeaderMismatch (`-32020`).
	const meta = isRecord(params._meta) ? params._meta : null;
	const metaVersion = meta?.[MCP_PROTOCOL_VERSION_META_KEY];
	if (metaVersion !== MODERN_PROTOCOL_VERSION) {
		if (typeof metaVersion === "string") {
			return {
				code: ERR_HEADER_MISMATCH,
				message:
					"Header mismatch: MCP-Protocol-Version must equal the request _meta protocol version",
				data: {
					header: MCP_PROTOCOL_VERSION_HEADER,
					expected: MODERN_PROTOCOL_VERSION,
					received: metaVersion,
				},
			};
		}
		return {
			code: -32_602,
			message:
				"Invalid params: request _meta must carry io.modelcontextprotocol/protocolVersion=2026-07-28",
			data: { field: "_meta.io.modelcontextprotocol/protocolVersion" },
		};
	}
	// The 2026-07-28 wire makes clientInfo optional. clientCapabilities remains required on
	// every modern request, including server/discover. (`meta` is non-null here
	// — a null `meta` already failed the protocol-version gate above — but TS
	// cannot narrow through the string comparison.)
	const clientCapabilities = meta?.[MCP_CLIENT_CAPABILITIES_META_KEY];
	if (!isRecord(clientCapabilities)) {
		return {
			code: -32_602,
			message:
				"Invalid params: request _meta must carry io.modelcontextprotocol/clientCapabilities",
			data: { field: "_meta.io.modelcontextprotocol/clientCapabilities" },
		};
	}

	// 2026-07-28 `-32021`: if the caller declares required client extensions,
	// every modern request must advertise them under
	// `clientCapabilities.extensions`. `server/discover` must carry the client
	// capabilities object but is exempt from server-required extensions because
	// discovery is how the client learns which extensions are required.
	if (!isDiscover && requiredClientExtensions.length > 0) {
		const extensions = isRecord(clientCapabilities.extensions)
			? clientCapabilities.extensions
			: {};
		const missing = requiredClientExtensions.filter(
			(ext) => !(ext in extensions),
		);
		if (missing.length > 0) {
			// `data.requiredCapabilities` is a ClientCapabilities OBJECT per the
			// spec schema — the current SDK v2 error parser rejects an array shape.
			return {
				code: ERR_MISSING_REQUIRED_CLIENT_CAPABILITY,
				message: "Missing required client capability",
				data: {
					requiredCapabilities: {
						extensions: Object.fromEntries(missing.map((ext) => [ext, {}])),
					},
				},
			};
		}
	}
	return null;
}

const SSE_ENCODER = new TextEncoder();

export function encodeSseMessage(message: JSONRPCMessage): Uint8Array {
	return SSE_ENCODER.encode(
		`event: message\ndata: ${JSON.stringify(message)}\n\n`,
	);
}
