/**
 * Read-only WebMCP endpoint for Emdash tenant sites.
 *
 * The browser bridge is the shared `@tedix/webmcp-core` ES module (it follows
 * Cloudflare's `mcp-server-client` pack shape) while the backing endpoint
 * implements the stateless MCP 2026-07-28 request model. This is a public
 * surface: inputs and tenant subrequests are bounded by the runtime.
 */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WEBMCP_BRIDGE_PROTOCOL_VERSION } from "@tedix/webmcp-core/bridge-script";
import {
	WEBMCP_BRIDGE_PATH,
	WEBMCP_MCP_PATH,
	webMcpBridgeScriptResponse,
} from "./webmcp-bridge";
import { toolsForOrg, type WebMcpOrgInfo } from "./webmcp-tool-packs";
import { readPage, searchSite } from "./webmcp-tools";

/** Kept in lockstep with the shared bridge so the endpoint and script agree. */
export const WEBMCP_PROTOCOL_VERSION = WEBMCP_BRIDGE_PROTOCOL_VERSION;

const WEBMCP_REQUEST_MAX_BYTES = 16 * 1024;
const TOOL_LIST_TTL_MS = 60 * 60 * 1_000;

interface WebMcpRateLimiter {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}

export async function handleWebMcpRequest(
	request: Request,
	org: WebMcpOrgInfo,
	pathname: string,
	rateLimiter: WebMcpRateLimiter,
): Promise<Response | null> {
	if (pathname === WEBMCP_BRIDGE_PATH) {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response("Method Not Allowed", {
				status: 405,
				headers: { Allow: "GET, HEAD" },
			});
		}
		if (org.webMcpToolPacks.length === 0)
			return new Response("Not Found", { status: 404 });
		return webMcpBridgeScriptResponse(request.method === "HEAD");
	}
	if (pathname !== WEBMCP_MCP_PATH) return null;
	if (org.webMcpToolPacks.length === 0)
		return new Response("Not Found", { status: 404 });
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { Allow: "POST" },
		});
	}

	const actor = request.headers.get("cf-connecting-ip") ?? "unknown";
	const rate = await rateLimiter.limit({ key: `${org.slug}:${actor}` });
	if (!rate.success) {
		return jsonRpcResponse(
			{
				jsonrpc: "2.0",
				id: null,
				error: { code: -32000, message: "Rate limit exceeded" },
			},
			429,
			{ "retry-after": "60" },
		);
	}
	return handleWebMcpJsonRpc(request, org);
}

type JsonRpcId = string | number;
interface JsonRpcRequestBody {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: Record<string, unknown>;
	_meta: Record<string, unknown>;
}

function jsonRpcResponse(
	body: unknown,
	status = 200,
	extraHeaders?: HeadersInit,
): Response {
	const headers = new Headers(extraHeaders);
	headers.set("content-type", "application/json; charset=utf-8");
	headers.set("x-content-type-options", "nosniff");
	return new Response(JSON.stringify(body), { status, headers });
}

function rpcError(
	id: JsonRpcId | null,
	code: number,
	message: string,
	status = 200,
): Response {
	return jsonRpcResponse(
		{ jsonrpc: "2.0", id, error: { code, message } },
		status,
	);
}

function hasOnlyKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
): boolean {
	const keys = Object.keys(value);
	return keys.every((key) => allowed.includes(key));
}

async function readBoundedRequestBody(request: Request): Promise<string> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > WEBMCP_REQUEST_MAX_BYTES) {
		throw new Error("Request body too large");
	}
	if (!request.body) return "";
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > WEBMCP_REQUEST_MAX_BYTES)
				throw new Error("Request body too large");
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		void reader.cancel();
	}
}

function validateProtocolRequest(
	value: unknown,
	request: Request,
): JsonRpcRequestBody | string {
	if (
		!isRecord(value) ||
		!hasOnlyKeys(value, ["jsonrpc", "id", "method", "params", "_meta"])
	)
		return "Invalid JSON-RPC request";
	if (value.jsonrpc !== "2.0") return "jsonrpc must be 2.0";
	if (typeof value.id !== "string" && typeof value.id !== "number")
		return "id must be a string or number";
	if (typeof value.method !== "string") return "method must be a string";
	if (value.params !== undefined && !isRecord(value.params))
		return "params must be an object";
	if (!isRecord(value._meta)) return "_meta is required";
	if (
		value._meta["io.modelcontextprotocol/protocolVersion"] !==
		WEBMCP_PROTOCOL_VERSION
	)
		return `Unsupported protocol version; expected ${WEBMCP_PROTOCOL_VERSION}`;
	if (!isRecord(value._meta["io.modelcontextprotocol/clientInfo"]))
		return "clientInfo metadata is required";
	if (!isRecord(value._meta["io.modelcontextprotocol/clientCapabilities"]))
		return "clientCapabilities metadata is required";
	const headerVersion = request.headers.get("mcp-protocol-version");
	const headerMethod = request.headers.get("mcp-method");
	if (
		headerVersion !== WEBMCP_PROTOCOL_VERSION ||
		headerMethod !== value.method
	)
		return "MCP routing headers do not match the request";
	if (
		value.method === "tools/call" &&
		request.headers.get("mcp-name") !== value.params?.name
	)
		return "Mcp-Name does not match the tool call";
	return value as unknown as JsonRpcRequestBody;
}

async function handleWebMcpJsonRpc(
	request: Request,
	org: WebMcpOrgInfo,
): Promise<Response> {
	if (
		!(request.headers.get("content-type") ?? "")
			.toLowerCase()
			.startsWith("application/json")
	)
		return rpcError(null, -32600, "Content-Type must be application/json", 415);
	let decoded: unknown;
	try {
		decoded = JSON.parse(await readBoundedRequestBody(request));
	} catch (error) {
		const tooLarge =
			error instanceof Error && error.message === "Request body too large";
		return rpcError(
			null,
			tooLarge ? -32600 : -32700,
			tooLarge ? "Request body too large" : "Parse error",
			tooLarge ? 413 : 200,
		);
	}
	const validated = validateProtocolRequest(decoded, request);
	if (typeof validated === "string")
		return rpcError(
			isRecord(decoded) &&
				(typeof decoded.id === "string" || typeof decoded.id === "number")
				? decoded.id
				: null,
			-32600,
			validated,
		);
	const { id, method, params } = validated;

	if (method === "tools/list") {
		if (
			params &&
			(!hasOnlyKeys(params, ["cursor"]) ||
				(params.cursor !== undefined && typeof params.cursor !== "string"))
		)
			return rpcError(id, -32602, "Invalid tools/list parameters");
		if (params?.cursor)
			return rpcError(id, -32602, "Pagination cursor is not supported");
		return jsonRpcResponse({
			jsonrpc: "2.0",
			id,
			result: {
				resultType: "complete",
				tools: toolsForOrg(org),
				ttlMs: TOOL_LIST_TTL_MS,
				cacheScope: "public",
			},
		});
	}

	if (method === "tools/call") {
		if (
			!params ||
			!hasOnlyKeys(params, ["name", "arguments"]) ||
			typeof params.name !== "string" ||
			(params.arguments !== undefined && !isRecord(params.arguments))
		)
			return rpcError(id, -32602, "Invalid tools/call parameters");
		const tool = toolsForOrg(org).find(
			(candidate) => candidate.name === params.name,
		);
		if (!tool)
			return rpcError(id, -32602, `Unknown or disabled tool: ${params.name}`);
		try {
			const result = await callWebMcpTool(
				org,
				params.name,
				(params.arguments ?? {}) as Record<string, unknown>,
			);
			return jsonRpcResponse({
				jsonrpc: "2.0",
				id,
				result: { resultType: "complete", ...result },
			});
		} catch (error) {
			const message =
				error instanceof Error ? error.message : "Tool execution failed";
			return jsonRpcResponse({
				jsonrpc: "2.0",
				id,
				result: {
					resultType: "complete",
					content: [{ type: "text", text: `Error: ${message}` }],
					isError: true,
				},
			});
		}
	}

	return rpcError(id, -32601, `Method not found: ${method}`);
}

async function callWebMcpTool(
	org: WebMcpOrgInfo,
	name: string,
	args: Record<string, unknown>,
) {
	if (name === "search_site") {
		if (
			!hasOnlyKeys(args, ["query", "collections", "locale", "limit"]) ||
			typeof args.query !== "string"
		)
			throw new Error("query must be a string");
		if (
			args.collections !== undefined &&
			(!Array.isArray(args.collections) ||
				args.collections.length > 20 ||
				args.collections.some(
					(value) =>
						typeof value !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(value),
				))
		)
			throw new Error("collections must contain valid collection slugs");
		if (
			args.locale !== undefined &&
			(typeof args.locale !== "string" ||
				!/^[a-zA-Z0-9-]{1,35}$/.test(args.locale))
		)
			throw new Error("locale must be a valid locale code");
		if (
			args.limit !== undefined &&
			(typeof args.limit !== "number" ||
				!Number.isInteger(args.limit) ||
				args.limit < 1 ||
				args.limit > 100)
		)
			throw new Error("limit must be an integer from 1 to 100");
		return searchSite(org, args.query, {
			collections: args.collections as string[] | undefined,
			locale: args.locale as string | undefined,
			limit: (args.limit as number | undefined) ?? 10,
		});
	}
	if (name === "read_page") {
		if (!hasOnlyKeys(args, ["path"]) || typeof args.path !== "string")
			throw new Error("path must be a string");
		return readPage(org, args.path);
	}
	throw new Error(`Unknown tool: ${name}`);
}
