import type {
	JSONRPCMessage,
	JSONRPCRequest,
} from "@modelcontextprotocol/server";
import type { McpTaskHandlers } from "./tasks";
import type { CorsOptions } from "./transport-protocol";

export interface McpResultCacheHint {
	ttlMs: number;
	cacheScope: "private" | "public";
}

export const DEFAULT_MCP_CACHE_HINT: McpResultCacheHint = {
	ttlMs: 60_000,
	cacheScope: "private",
};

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

export interface TransportOptions {
	cors?: CorsOptions;
	/**
	 * Backstop for a dispatched request the server never answers. Tests inject a
	 * short value; production defaults to 45 seconds.
	 */
	unansweredTimeoutMs?: number;
	/** Trusted per-tool budget for the custom transport; never shortens its default backstop. */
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
