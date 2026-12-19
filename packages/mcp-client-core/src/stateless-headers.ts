import {
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_NAME_HEADER,
	MCP_PROTOCOL_VERSION_HEADER,
	mcpRequestTargetName,
} from "@tedix/mcp-shared/protocol";

export class McpJsonRpcError extends Error {
	readonly code: number;
	readonly data?: unknown;
	readonly status: number;

	constructor(
		method: string,
		status: number,
		error: { code: number; message?: string; data?: unknown },
	) {
		super(
			`MCP ${method} error (${error.code}): ${error.message ?? "Unknown JSON-RPC error"}`,
		);
		this.name = "McpJsonRpcError";
		this.code = error.code;
		this.data = error.data;
		this.status = status;
	}
}

export function isHeaderMismatchError(error: unknown): boolean {
	return error instanceof McpJsonRpcError && error.code === -32020;
}

export function modernRequestHeaders(
	method: string,
	params: Record<string, unknown> | undefined,
	modern: boolean,
): Record<string, string> {
	const headers: Record<string, string> = { [MCP_METHOD_HEADER]: method };
	const target = mcpRequestTargetName(method, params);
	if (target) headers[MCP_NAME_HEADER] = target;
	if (modern)
		headers[MCP_PROTOCOL_VERSION_HEADER] = MCP_MODERN_PROTOCOL_VERSION;
	return headers;
}
