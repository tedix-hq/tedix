import type { JSONRPCRequest } from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { validateInboundMcpParamHeaders } from "./mcp-param-headers";
import {
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_MODERN_PROTOCOL_VERSION as MODERN_PROTOCOL_VERSION,
} from "./protocol";
import {
	ERR_HEADER_MISMATCH,
	ERR_UNSUPPORTED_PROTOCOL_VERSION,
	rpcError,
	validateModernProtocolHeaders,
} from "./transport-protocol";
import type { StatelessMcpTransportContext } from "./transport-internal";

const TEDIX_INPUT_RESPONSES_META_KEY = "tedix/inputResponses";

function firstInputResponseContent(
	inputResponses: Record<string, unknown>,
): Record<string, unknown> | undefined {
	for (const response of Object.values(inputResponses)) {
		if (!isRecord(response)) continue;
		if (isRecord(response.content)) return response.content;
		return response;
	}
	return undefined;
}

export function validateProtocolVersion(
	transport: StatelessMcpTransportContext,
	request: Request,
	requestId?: string | number,
): Response | undefined {
	const v = request.headers.get(MCP_PROTOCOL_VERSION_HEADER);
	const supported = transport.supportedVersions();
	if (v !== null && !supported.includes(v)) {
		return rpcError(
			400,
			ERR_UNSUPPORTED_PROTOCOL_VERSION,
			"Unsupported protocol version",
			transport.cors,
			{ supported, requested: v },
			requestId,
		);
	}
	return undefined;
}

/**
 * Modern (`2026-07-28`) request binding. Delegates to the exported
 * {@link validateModernProtocolHeaders} ladder (shared with any fast-path
 * caller that validates a modern request outside `mountMcp()`'s McpServer
 * dispatch) and turns a violation into this transport's JSON-RPC error
 * `Response`. Only enforced when the caller declares the modern revision
 * via `MCP-Protocol-Version`; legacy and unscoped requests are untouched,
 * so external hosts keep working.
 */
export function validateModernRequest(
	transport: StatelessMcpTransportContext,
	request: Request,
	rpcRequest: JSONRPCRequest,
): Response | undefined {
	const params = isRecord(rpcRequest.params) ? rpcRequest.params : {};
	const violation = validateModernProtocolHeaders({
		headers: request.headers,
		method: rpcRequest.method,
		params,
		requiredClientExtensions: transport.requiredClientExtensions,
	});
	if (!violation) return undefined;
	return rpcError(
		// Modern method-not-found (removed `initialize`) maps to HTTP 404,
		// mirroring the post-dispatch -32601 mapping in handlePost and the
		// fast-path jsonRpcEnvelopeErrorResponse.
		violation.code === -32_601 ? 404 : 400,
		violation.code,
		violation.message,
		transport.cors,
		violation.data,
		rpcRequest.id,
	);
}

/**
 * `MCP-Protocol-Version` header ↔ `_meta` protocol-version cross-check.
 * The header-present-but-unsupported case is already rejected by
 * {@link validateProtocolVersion} (`-32022`, HTTP 400), so the only failure
 * left here is a disagreement between the header and the request's own
 * `_meta` claim — a `HeaderMismatch` (`-32020`, HTTP 400), not an
 * unsupported version.
 */
export function validateRequestProtocolVersion(
	transport: StatelessMcpTransportContext,
	request: Request,
	rpcRequest: JSONRPCRequest,
): Response | undefined {
	const params = isRecord(rpcRequest.params) ? rpcRequest.params : null;
	const meta = isRecord(params?._meta) ? params._meta : null;
	const requested =
		typeof meta?.[MCP_PROTOCOL_VERSION_META_KEY] === "string"
			? meta[MCP_PROTOCOL_VERSION_META_KEY]
			: undefined;
	if (!requested) return undefined;

	const header = request.headers.get(MCP_PROTOCOL_VERSION_HEADER);
	if (header !== requested) {
		return rpcError(
			400,
			ERR_HEADER_MISMATCH,
			"Header mismatch: MCP-Protocol-Version must equal the request _meta protocol version",
			transport.cors,
			{
				header: MCP_PROTOCOL_VERSION_HEADER,
				expected: requested,
				received: header,
			},
			rpcRequest.id,
		);
	}
	return undefined;
}

/**
 * SEP-2243 inbound `Mcp-Param-*` validation for `tools/call`. Only modern
 * (2026-07-28) callers bind custom headers, so this is a no-op unless the
 * caller declared the modern revision AND a `toolSchemaLookup` is wired.
 * Resolves the called tool's `inputSchema`, and rejects a header ↔ body
 * disagreement on any `x-mcp-header`-bound property with `-32020` + HTTP 400
 * — matching the SDK v2 serving entry's `validateMcpParamHeaders`. This
 * closes the inbound side of SEP-2243 (Tedix already sends these headers
 * outbound via {@link buildMcpParamHeaders}).
 */
export function validateInboundParamHeaders(
	transport: StatelessMcpTransportContext,
	request: Request,
	rpcRequest: JSONRPCRequest,
): Response | undefined {
	if (rpcRequest.method !== "tools/call" || !transport.toolSchemaLookup) {
		return undefined;
	}
	if (
		request.headers.get(MCP_PROTOCOL_VERSION_HEADER)?.trim() !==
		MODERN_PROTOCOL_VERSION
	) {
		return undefined;
	}
	const params = isRecord(rpcRequest.params) ? rpcRequest.params : undefined;
	const toolName = typeof params?.name === "string" ? params.name : undefined;
	if (!toolName) return undefined;

	let inputSchema: Record<string, unknown> | undefined;
	try {
		inputSchema = transport.toolSchemaLookup(toolName);
	} catch {
		// A schema lookup failure must never block dispatch (fail-safe, like
		// the outbound side); skip inbound param validation for this call.
		return undefined;
	}
	const args = isRecord(params?.arguments) ? params.arguments : undefined;
	const violation = validateInboundMcpParamHeaders(
		inputSchema,
		args,
		request.headers,
	);
	if (!violation) return undefined;
	return rpcError(
		400,
		violation.code,
		violation.message,
		transport.cors,
		violation.data.mismatch,
		rpcRequest.id,
	);
}

export function normalizeCanonicalMrtrRetry(
	request: JSONRPCRequest,
): JSONRPCRequest {
	if (request.method !== "tools/call") return request;
	const params = isRecord(request.params) ? request.params : null;
	if (!params) return request;
	const inputResponses = isRecord(params.inputResponses)
		? params.inputResponses
		: undefined;
	if (!inputResponses && params.requestState === undefined) return request;

	const meta = isRecord(params._meta) ? { ...params._meta } : {};
	if (!isRecord(meta[TEDIX_INPUT_RESPONSES_META_KEY])) {
		meta[TEDIX_INPUT_RESPONSES_META_KEY] = {
			requestState: params.requestState,
			inputResponses,
			...(inputResponses
				? { content: firstInputResponseContent(inputResponses) }
				: {}),
		};
	}
	return { ...request, params: { ...params, _meta: meta } };
}
