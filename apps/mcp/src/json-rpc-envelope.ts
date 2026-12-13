import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_SERVER_INFO_META_KEY,
} from "@tedix/mcp-shared/protocol";
import {
	MCP_SUPPORTED_PROTOCOL_VERSIONS,
	validateModernProtocolHeaders,
} from "@tedix/mcp-shared/transport-protocol";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import type { ResolvedApp } from "./resolution";

/**
 * JSON-RPC envelope reading and response shaping for the Worker's modern
 * fast paths, which answer some MCP requests before building a server.
 */

export interface JsonRpcEnvelope {
	body: Record<string, unknown>;
}

type JsonRpcEnvelopeRead = JsonRpcEnvelope | { error: Response } | null;

export function jsonRpcEnvelopeResponse(
	envelope: JsonRpcEnvelope,
	result: Record<string, unknown>,
	init?: ResponseInit,
): Response {
	const payload = {
		jsonrpc: "2.0",
		id: envelope.body.id ?? null,
		result,
	};
	const headers = new Headers(init?.headers);
	headers.set("Content-Type", "application/json");
	return new Response(JSON.stringify(payload), { ...init, headers });
}

/** The handshake identity directories and hosts show for this server. */
export function resolvedMcpServerInfo(
	resolvedApp: Pick<ResolvedApp, "metadata"> & {
		app: Pick<ResolvedApp["app"], "name" | "description" | "logoUrl">;
	},
) {
	const config = resolvedApp.metadata?.mcpConfig;
	const name =
		(config?.serverName as string | undefined) ?? `${resolvedApp.app.name} MCP`;
	const websiteUrl = config?.resourceDocumentation as string | undefined;
	const icon = resolvedApp.app.logoUrl;
	return {
		name,
		title: name,
		version: (config?.serverVersion as string | undefined) ?? "1.0.0",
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
		const clone = request.clone();
		if (
			Number(clone.headers.get("content-length")) > MCP_REQUEST_BODY_MAX_BYTES
		) {
			return { error: requestBodyTooLargeResponse() };
		}
		if (!clone.body) return null;
		const reader = clone.body.getReader();
		const chunks: Uint8Array[] = [];
		let received = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				received += value.byteLength;
				if (received > MCP_REQUEST_BODY_MAX_BYTES) {
					// Cancelling a cloned (teed) branch can wait for the original
					// body, which remains unread until routing finishes.
					void reader.cancel().catch(() => {});
					return { error: requestBodyTooLargeResponse() };
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const bytes = new Uint8Array(received);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const body = JSON.parse(new TextDecoder().decode(bytes));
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
 * Fast-path JSON-RPC error envelope. The ladder codes (`-32600`/`-32020`/`-32021`)
 * and `-32022` answer 400, while method-not-found (`-32601`, e.g.
 * `subscriptions/listen` without the `MCP_SUBSCRIPTIONS` binding) answers 404
 * per the modern spec's method-not-found → HTTP 404 mapping.
 */
export function jsonRpcEnvelopeErrorResponse(
	envelope: JsonRpcEnvelope,
	code: number,
	message: string,
	data?: Record<string, unknown>,
): Response {
	const payload = {
		jsonrpc: "2.0",
		id: envelope.body.id ?? null,
		error: { code, message, ...(data ? { data } : {}) },
	};
	return new Response(JSON.stringify(payload), {
		status: code === -32_601 ? 404 : 400,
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
	const requestId = envelope?.body.id;
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			id:
				typeof requestId === "string" || typeof requestId === "number"
					? requestId
					: null,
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

function requestBodyTooLargeResponse(): Response {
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
