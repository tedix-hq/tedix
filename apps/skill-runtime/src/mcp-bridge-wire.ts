import {
	MCP_BRIDGE_TIMEOUT_MS,
	McpUpstreamError,
	McpUpstreamTimeoutError,
} from "./mcp-bridge-errors";
import { buildModernMcpBridgeRequest } from "./mcp-bridge-utils";
import {
	McpUpstreamResponseTooLargeError,
	readBoundedMcpResponseText,
	unwrapMcpResponseBody,
} from "./mcp-response-reader";

export type PostMcpJsonRpc = (
	body: unknown,
	options?: {
		targetUrl?: string;
		pendingTediTaskId?: string;
		paramHeaders?: Record<string, string>;
	},
) => Promise<{ text: string; contentType: string | null }>;

export function createMcpJsonRpcPost({
	service,
	url,
	headers,
	namespace,
	method,
}: {
	service: Fetcher;
	url: string;
	headers: Record<string, string>;
	namespace: string;
	method: string;
}): PostMcpJsonRpc {
	return async (
		body,
		{ targetUrl = url, pendingTediTaskId, paramHeaders } = {},
	) => {
		const modernRequest = buildModernMcpBridgeRequest(body);
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), MCP_BRIDGE_TIMEOUT_MS);
		try {
			const res = await service.fetch(targetUrl, {
				method: "POST",
				headers: {
					...headers,
					...paramHeaders,
					...modernRequest.headers,
					...(pendingTediTaskId
						? { "X-Tedix-Workflow-Tedi-Task-Id": pendingTediTaskId }
						: {}),
				},
				body: JSON.stringify(modernRequest.body),
				signal: controller.signal,
			});
			const text = await readBoundedMcpResponseText(res);
			if (!res.ok) {
				throw new McpUpstreamError(res.status, text);
			}
			return { text, contentType: res.headers.get("content-type") };
		} catch (error) {
			if (
				controller.signal.aborted &&
				!(error instanceof McpUpstreamResponseTooLargeError)
			) {
				throw new McpUpstreamTimeoutError(namespace, method, targetUrl);
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	};
}

export function unwrapJsonRpcResult(
	text: string,
	contentType: string | null,
): unknown {
	const body = unwrapMcpResponseBody(text, contentType);
	const parsed = JSON.parse(body) as {
		result?: unknown;
		error?: { code?: number; message?: string };
	};
	if (parsed.error) {
		throw new Error(
			`MCP error ${parsed.error.code ?? "unknown"}: ${
				parsed.error.message ?? "unknown"
			}`,
		);
	}
	return parsed.result !== undefined ? parsed.result : parsed;
}

/** Parse an already deframed JSON-RPC tool response without raising RPC errors. */
export function parseToolResult(body: string): unknown {
	try {
		const parsed = JSON.parse(body) as { result?: unknown };
		return parsed && typeof parsed === "object" && "result" in parsed
			? parsed.result
			: parsed;
	} catch {
		return null;
	}
}
