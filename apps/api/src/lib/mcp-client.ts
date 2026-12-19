/**
 * Direct MCP Client: tool calls and one-off requests
 *
 * Calls one MCP server per request (tool tests, adapters, provider events)
 * without the Agents SDK's state management, on the session built by
 * `./mcp-client-connect`. Catalog scans live in `./mcp-client-scan` and
 * `./mcp-client-listing`.
 *
 * @see https://modelcontextprotocol.io/specification/
 */

import { encodeMcpHeaderValue } from "@tedix/mcp-shared/mcp-param-headers";
import {
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_NAME_HEADER,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_RESULT_TYPE_INPUT_REQUIRED,
	readInputRequiredResult,
} from "@tedix/mcp-shared/protocol";
import {
	AuthRequiredError,
	createMcpSession,
	defaultFetch,
	eraKey,
	errorMessage,
	type FetchFn,
	forgetEra,
	InputRequiredError,
	isTimeout,
	type McpSession,
	RESULT_OBJECT,
	rememberedEra,
	rememberEra,
} from "./mcp-client-connect";

// Entry points the mcp-client suite imports from here; app code imports the owning modules.
export { resetMcpEraCache } from "./mcp-client-connect";
export { listMcpToolsForDrift } from "./mcp-client-listing";
export { connectMcpServer } from "./mcp-client-scan";

// =============================================================================
// Shared MCP Utilities (used by health and eval workflows)
// =============================================================================

/**
 * Build the MCP endpoint URL from a base URL (sets pathname to /mcp).
 */
export function buildMcpUrl(mcpBaseUrl: string): string {
	const url = new URL(mcpBaseUrl);
	url.pathname = "/mcp";
	return url.toString();
}

/**
 * Build the X-Tedix-Host header value for subdomain routing.
 */
export function buildMcpHost(appSlug: string, mcpBaseUrl: string): string {
	const url = new URL(mcpBaseUrl);
	return `${appSlug}.${url.hostname}`;
}

// =============================================================================
// Tool Call Interface
// =============================================================================

export interface ToolCallResult {
	success: boolean;
	output?: unknown;
	/** Full MCP result including vendor extensions like _meta, structuredContent */
	rawResult?: Record<string, unknown>;
	error?: string;
	errorCode?: string;
	latencyMs: number;
	isError?: boolean;
}

export interface CallMcpToolOptions {
	timeout?: number;
	signal?: AbortSignal;
	fetchFn?: FetchFn;
	headers?: Record<string, string>;
	clientName?: string;
	clientCapabilities?: Record<string, unknown>;
}

/**
 * Call an MCP tool and return its result
 *
 * `tools/call` is sent exactly once: input_required is reported as
 * `INPUT_REQUIRED` (never auto-fulfilled), and the explicit tool definition
 * disables the SDK's `-32020` list-and-resend.
 *
 * @param endpoint - The MCP server endpoint URL
 * @param toolName - Name of the tool to call
 * @param args - Arguments to pass to the tool
 * @param options - Call options (including timeout and cancellation)
 * @throws The signal's reason when the caller aborts the call.
 */
export async function callMcpTool(
	endpoint: string,
	toolName: string,
	args: Record<string, unknown>,
	options: CallMcpToolOptions = {},
): Promise<ToolCallResult> {
	const { timeout = 15000, signal } = options;
	signal?.throwIfAborted();
	const startTime = Date.now();

	// Validate URL
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return {
			success: false,
			error: "Invalid URL",
			errorCode: "INVALID_URL",
			latencyMs: 0,
		};
	}

	if (!["http:", "https:"].includes(url.protocol)) {
		return {
			success: false,
			error: `Invalid protocol: ${url.protocol}`,
			errorCode: "INVALID_PROTOCOL",
			latencyMs: 0,
		};
	}

	let session: McpSession | undefined;
	let key: string | undefined;
	let stage: "connect" | "call" = "connect";
	try {
		if (url.pathname.toLowerCase().endsWith("/sse"))
			throw new Error(
				"Legacy MCP SSE transport is not supported; use MCP 2026-07-28 Streamable HTTP",
			);

		session = await createMcpSession(endpoint, {
			fetchFn: options.fetchFn ?? defaultFetch,
			signal,
			headers: options.headers,
			clientName: options.clientName,
			clientCapabilities: options.clientCapabilities,
		});
		key = await eraKey(endpoint, options.headers);
		await session.connect({ timeout, signal, prior: rememberedEra(key) });
		rememberEra(key, session.client);

		stage = "call";
		const { client } = session;
		const result = (await session.run(() =>
			client.callTool(
				{ name: toolName, arguments: args },
				{
					timeout,
					signal,
					allowInputRequired: true,
					toolDefinition: { name: toolName, inputSchema: { type: "object" } },
				},
			),
		)) as Record<string, unknown>;
		signal?.throwIfAborted();

		const inputRequired = readInputRequiredResult(result);
		if (inputRequired) {
			throw new InputRequiredError(
				toolName,
				inputRequired.inputRequests,
				inputRequired.requestState,
			);
		}

		const rawResult = {
			content: result.content,
			isError: result.isError as boolean | undefined,
			_meta: result._meta,
			structuredContent: result.structuredContent,
		};
		return {
			success: true,
			output: rawResult.content,
			rawResult,
			isError: rawResult.isError,
			latencyMs: Date.now() - startTime,
		};
	} catch (e) {
		signal?.throwIfAborted();
		const latencyMs = Date.now() - startTime;
		// A JSON-RPC error answering tools/call says nothing about the era.
		if (
			key &&
			(stage === "connect" ||
				!(session && e instanceof session.sdk.ProtocolError))
		)
			forgetEra(key);

		if (e instanceof AuthRequiredError) {
			return {
				success: false,
				error: e.message,
				errorCode: "AUTH_REQUIRED",
				latencyMs,
			};
		}

		if (e instanceof InputRequiredError) {
			return {
				success: false,
				error: e.message,
				errorCode: "INPUT_REQUIRED",
				rawResult: {
					resultType: MCP_RESULT_TYPE_INPUT_REQUIRED,
					...(e.inputRequests ? { inputRequests: e.inputRequests } : {}),
					...(e.requestState ? { requestState: e.requestState } : {}),
				},
				isError: true,
				latencyMs,
			};
		}

		const error = session
			? errorMessage(session.sdk, e)
			: e instanceof Error
				? e.message
				: String(e);
		let errorCode = "UNKNOWN";
		if (
			(session && isTimeout(session.sdk, e)) ||
			error.includes("timeout") ||
			error.includes("aborted")
		) {
			errorCode = "TIMEOUT";
		} else if (error.includes("401") || error.includes("403")) {
			errorCode = "AUTH_REQUIRED";
		}

		return { success: false, error, errorCode, latencyMs };
	} finally {
		await session?.close();
	}
}

/**
 * One request for a JSON-RPC method the SDK has no typed helper for, such as
 * the draft SEP-3415 `events/*` extension methods. Throws on any failure; an
 * auth refusal surfaces as {@link AuthRequiredError}. The caller validates
 * the result object. The version comes from the successful SDK handshake.
 */
export async function requestMcpMethod(
	endpoint: string,
	method: string,
	params: Record<string, unknown>,
	options: {
		fetchFn: FetchFn;
		headers?: Record<string, string>;
		clientCapabilities?: Record<string, unknown>;
		timeout?: number;
	},
) {
	const timeout = options.timeout ?? 15_000;
	// The SDK's routing table does not include the Events extension.
	const eventName =
		method === "events/poll" && typeof params.name === "string"
			? encodeMcpHeaderValue(params.name)
			: undefined;
	const fetchFn: FetchFn = eventName
		? (url, init) => {
				const headers = new Headers(init?.headers);
				if (
					headers.get(MCP_PROTOCOL_VERSION_HEADER) !==
						MCP_MODERN_PROTOCOL_VERSION ||
					headers.get(MCP_METHOD_HEADER) !== method
				)
					return options.fetchFn(url, init);
				headers.set(MCP_NAME_HEADER, eventName);
				return options.fetchFn(url, { ...init, headers });
			}
		: options.fetchFn;
	const sessionOptions = {
		fetchFn,
		headers: options.headers,
		clientCapabilities: options.clientCapabilities,
	};
	let session = await createMcpSession(endpoint, sessionOptions);
	try {
		try {
			await session.connect({ timeout });
		} catch (error) {
			const { sdk } = session;
			// Some older endpoints return a 5xx to server/discover. Try the
			// initialize handshake before sending any extension request.
			if (
				!(error instanceof sdk.SdkHttpError) ||
				error.code !== sdk.SdkErrorCode.EraNegotiationFailed ||
				error.status < 500
			)
				throw error;
			await session.close();
			session = await createMcpSession(endpoint, sessionOptions);
			await session.connect({ timeout, prior: { kind: "legacy" } });
		}
		const protocolVersion = session.client.getNegotiatedProtocolVersion();
		if (!protocolVersion) throw new Error("No negotiated MCP protocol version");
		const result = await session.run(() =>
			session.client.request({ method, params }, RESULT_OBJECT, { timeout }),
		);
		return { result, protocolVersion };
	} finally {
		await session.close();
	}
}
