/**
 * Connect to one MCP server and extract its capabilities in a single
 * bounded scan (scans, health checks, catalog imports).
 */

import {
	AuthRequiredError,
	classifyConnectFailure,
	createMcpSession,
	defaultFetch,
	type FetchFn,
	findScanPrecondition,
	type McpSession,
} from "./mcp-client-connect";
import { type McpServerInfo, readServerInfo } from "./mcp-client-listing";

export interface McpConnectionResult {
	success: boolean;
	serverInfo?: McpServerInfo;
	transport: "streamable-http" | "sse";
	requiresAuth: boolean;
	authUrl?: string;
	error?: string;
	errorCode?: string;
	httpStatus?: number;
	connectTimeMs: number;
	totalTimeMs: number;
	wafProvider?: string;
	partialAuth?: boolean;
}

/**
 * Connect to an MCP server and extract its capabilities
 *
 * Handles:
 * - Protocol era negotiation (2026-07-28 `server/discover`, or the older
 *   Streamable HTTP `initialize` handshake for external upstreams)
 * - OAuth requirement and WAF block detection
 * - Full tool/resource/prompt/skill schema extraction, bounded per list
 *
 * @param endpoint - The MCP server endpoint URL
 * @param options - Connection options
 */
export async function connectMcpServer(
	endpoint: string,
	options: {
		timeout?: number;
		preferredTransport?: "streamable-http" | "sse" | "auto";
		fetchFn?: FetchFn;
		headers?: Record<string, string>;
	} = {},
): Promise<McpConnectionResult> {
	const { timeout = 30000, preferredTransport = "auto" } = options;
	const startTime = Date.now();

	// Validate URL
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return {
			success: false,
			transport: "streamable-http",
			requiresAuth: false,
			error: "Invalid URL",
			errorCode: "INVALID_URL",
			connectTimeMs: 0,
			totalTimeMs: Date.now() - startTime,
		};
	}

	if (!["http:", "https:"].includes(url.protocol)) {
		return {
			success: false,
			transport: "streamable-http",
			requiresAuth: false,
			error: `Invalid protocol: ${url.protocol}`,
			errorCode: "INVALID_PROTOCOL",
			connectTimeMs: 0,
			totalTimeMs: Date.now() - startTime,
		};
	}

	// Current Tedix clients support only Streamable HTTP.
	const isSSE = url.pathname.toLowerCase().endsWith("/sse");
	if (isSSE || preferredTransport === "sse") {
		return {
			success: false,
			transport: "streamable-http",
			requiresAuth: false,
			error:
				"Legacy MCP SSE transport is not supported; use MCP 2026-07-28 Streamable HTTP",
			errorCode: "UNSUPPORTED_TRANSPORT",
			connectTimeMs: 0,
			totalTimeMs: Date.now() - startTime,
		};
	}
	const transport = "streamable-http" as const;

	const connectStartTime = Date.now();
	let session: McpSession | undefined;
	const fetchFn = options.fetchFn ?? defaultFetch;
	const deadline = AbortSignal.timeout(timeout);
	let responseStatus: number | undefined;

	try {
		session = await createMcpSession(endpoint, {
			fetchFn: async (input, init) => {
				const response = await fetchFn(input, {
					...init,
					signal: init?.signal
						? AbortSignal.any([init.signal, deadline])
						: deadline,
				});
				responseStatus = response.status;
				return response;
			},
			headers: options.headers,
		});
		await session.connect({ timeout });
		const serverInfo = await readServerInfo(session, timeout);
		// A list that hit the deadline is recorded as a failed list; the scan as a
		// whole has still run out of time.
		deadline.throwIfAborted();

		return {
			success: true,
			serverInfo,
			transport,
			requiresAuth: false,
			partialAuth: serverInfo.partialAuth,
			connectTimeMs: Date.now() - connectStartTime,
			totalTimeMs: Date.now() - startTime,
		};
	} catch (e) {
		const connectTimeMs = Date.now() - connectStartTime;

		if (e instanceof AuthRequiredError) {
			return {
				success: false,
				transport,
				requiresAuth: !e.isWafBlock,
				wafProvider: e.wafProvider,
				authUrl: e.authUrl,
				error: e.message,
				errorCode: e.isWafBlock ? "WAF_BLOCKED" : "AUTH_REQUIRED",
				connectTimeMs,
				totalTimeMs: Date.now() - startTime,
			};
		}

		const precondition = findScanPrecondition(e);
		if (precondition) {
			return {
				success: false,
				transport,
				requiresAuth: false,
				error: precondition.message,
				errorCode: "NOT_CONFIGURED",
				connectTimeMs,
				totalTimeMs: Date.now() - startTime,
			};
		}

		const { message, errorCode, httpStatus } = classifyConnectFailure(
			session?.sdk,
			e,
		);
		return {
			success: false,
			transport,
			requiresAuth: false,
			error: message,
			errorCode,
			httpStatus:
				httpStatus ??
				(errorCode === "INVALID_RESPONSE" ? responseStatus : undefined),
			connectTimeMs,
			totalTimeMs: Date.now() - startTime,
		};
	} finally {
		await session?.close();
	}
}
