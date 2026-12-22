import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WEBMCP_BRIDGE_PROTOCOL_VERSION } from "@tedix/webmcp-core/bridge-script";

/** Kept in lockstep with the shared bridge so the endpoint and script agree. */
export const WEBMCP_PROTOCOL_VERSION = WEBMCP_BRIDGE_PROTOCOL_VERSION;

const WEBMCP_REQUEST_MAX_BYTES = 16 * 1024;

type JsonRpcId = string | number;
interface JsonRpcRequestBody {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: Record<string, unknown>;
	_meta: Record<string, unknown>;
}

export function jsonRpcResponse(
	body: unknown,
	status = 200,
	extraHeaders?: HeadersInit,
): Response {
	const headers = new Headers(extraHeaders);
	headers.set("content-type", "application/json; charset=utf-8");
	headers.set("x-content-type-options", "nosniff");
	return new Response(JSON.stringify(body), { status, headers });
}

export function rpcError(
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

export function hasOnlyKeys(
	value: Record<string, unknown>,
	allowed: readonly string[],
): boolean {
	const keys = Object.keys(value);
	return keys.every((key) => allowed.includes(key));
}

export async function readBoundedRequestBody(
	request: Request,
): Promise<string> {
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

export function validateProtocolRequest(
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
