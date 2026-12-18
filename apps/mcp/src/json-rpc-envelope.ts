import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_SERVER_INFO_META_KEY,
} from "@tedix/mcp-shared/protocol";
import { readBoundedRequestBody } from "@tedix/mcp-shared/transport-body";
import {
	MCP_SUPPORTED_PROTOCOL_VERSIONS,
	validateModernProtocolHeaders,
} from "@tedix/mcp-shared/transport-protocol";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import type { ResolvedApp } from "./resolution-types";

/**
 * JSON-RPC envelope reading and response shaping for the Worker's modern
 * fast paths, which answer some MCP requests before building a server.
 */

export interface JsonRpcEnvelope {
	body: Record<string, unknown>;
}

type JsonRpcEnvelopeRead = JsonRpcEnvelope | { error: Response } | null;

/** JSON-RPC 2.0 responses may only echo a string or number id. */
function responseId(body: Record<string, unknown>): string | number | null {
	const id = body.id;
	return typeof id === "string" || typeof id === "number" ? id : null;
}

export function jsonRpcEnvelopeResponse(
	envelope: JsonRpcEnvelope,
	result: Record<string, unknown>,
	init?: ResponseInit,
): Response {
	const payload = {
		jsonrpc: "2.0",
		id: responseId(envelope.body),
		result,
	};
	const headers = new Headers(init?.headers);
	headers.set("Content-Type", "application/json");
	return new Response(JSON.stringify(payload), { ...init, headers });
}

/** The handshake identity directories and hosts show for this server. */
export function resolvedMcpServerInfo(resolvedApp: {
	metadata: { mcpConfig?: Record<string, unknown> } | null;
	app: Pick<ResolvedApp["app"], "name" | "description" | "logoUrl">;
}) {
	const config = resolvedApp.metadata?.mcpConfig;
	const serverName = config?.serverName;
	const serverVersion = config?.serverVersion;
	const resourceDocumentation = config?.resourceDocumentation;
	const name =
		typeof serverName === "string" ? serverName : `${resolvedApp.app.name} MCP`;
	const websiteUrl =
		typeof resourceDocumentation === "string" &&
		URL.canParse(resourceDocumentation) &&
		["http:", "https:"].includes(new URL(resourceDocumentation).protocol)
			? resourceDocumentation
			: undefined;
	const icon = resolvedApp.app.logoUrl;
	return {
		name,
		title: name,
		version: typeof serverVersion === "string" ? serverVersion : "1.0.0",
		...(resolvedApp.app.description
			? { description: resolvedApp.app.description }
			: {}),
		...(websiteUrl ? { websiteUrl } : {}),
		...(icon ? { icons: [{ src: icon }] } : {}),
	};
}

export function decorateModernFastPathResult(
	envelope: JsonRpcEnvelope,
	resolvedApp: ResolvedApp,
	result: Record<string, unknown>,
): Record<string, unknown> {
	const params = isRecord(envelope.body.params) ? envelope.body.params : {};
	const meta = isRecord(params._meta) ? params._meta : {};
	if (meta[MCP_PROTOCOL_VERSION_META_KEY] !== MCP_MODERN_PROTOCOL_VERSION) {
		return result;
	}
	const resultMeta = isRecord(result._meta) ? result._meta : {};
	return {
		...result,
		_meta: {
			...resultMeta,
			[MCP_SERVER_INFO_META_KEY]: resolvedMcpServerInfo(resolvedApp),
		},
	};
}

export async function readJsonRpcEnvelope(
	request: Request,
): Promise<JsonRpcEnvelopeRead> {
	try {
		const read = await readBoundedRequestBody(request.clone());
		if (read.tooLarge) return { error: requestBodyTooLargeResponse() };
		const body = JSON.parse(read.text);
		if (isRecord(body)) {
			return { body };
		}
		if (Array.isArray(body)) {
			return {
				error: jsonRpcEnvelopeErrorResponse(
					{ body: {} },
					-32_600,
					"Invalid Request: JSON-RPC batches are not supported",
				),
			};
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Fast-path JSON-RPC error envelope. Internal errors (`-32603`) answer 500,
 * method-not-found (`-32601`) answers 404, and other codes answer 400.
 */
export function jsonRpcEnvelopeErrorResponse(
	envelope: JsonRpcEnvelope,
	code: number,
	message: string,
	data?: Record<string, unknown>,
): Response {
	const payload = {
		jsonrpc: "2.0",
		id: responseId(envelope.body),
		error: { code, message, ...(data ? { data } : {}) },
	};
	return new Response(JSON.stringify(payload), {
		status: code === -32_603 ? 500 : code === -32_601 ? 404 : 400,
		headers: { "Content-Type": "application/json" },
	});
}

/** Early version gate used before auth/routing; preserve an echoable JSON-RPC id. */
export async function unsupportedProtocolVersionResponse(
	request: Request,
	requested: string,
): Promise<Response> {
	const envelope = await readJsonRpcEnvelope(request);
	if (envelope && "error" in envelope) return envelope.error;
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: envelope ? responseId(envelope.body) : null,
			error: {
				code: -32_022,
				message: "Unsupported MCP protocol version",
				data: { supported: MCP_SUPPORTED_PROTOCOL_VERSIONS, requested },
			},
		}),
		{ status: 400, headers: { "Content-Type": "application/json" } },
	);
}

export async function readJsonRpcBody(
	request: Request,
): Promise<Record<string, unknown> | null> {
	const envelope = await readJsonRpcEnvelope(request);
	return envelope && "body" in envelope ? envelope.body : null;
}

export function requestBodyTooLargeResponse(): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id: null,
			error: {
				code: -32_000,
				message: `Payload Too Large: Request body must not exceed ${MCP_REQUEST_BODY_MAX_BYTES} bytes. For large Output saves, use os.patch_os_output to send smaller changes.`,
			},
		}),
		{ status: 413, headers: { "Content-Type": "application/json" } },
	);
}

export function validateModernFastPathRequest(
	request: Request,
	envelope: JsonRpcEnvelope,
): Response | null {
	const method =
		typeof envelope.body.method === "string" ? envelope.body.method : "";
	const params = isRecord(envelope.body.params) ? envelope.body.params : {};
	const violation = validateModernProtocolHeaders({
		headers: request.headers,
		method,
		params,
	});
	if (!violation) return null;
	return jsonRpcEnvelopeErrorResponse(
		envelope,
		violation.code,
		violation.message,
		violation.data,
	);
}
