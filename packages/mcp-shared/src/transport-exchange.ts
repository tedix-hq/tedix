import {
	isJSONRPCErrorResponse,
	isJSONRPCRequest,
	isJSONRPCResultResponse,
} from "@modelcontextprotocol/server";
import type {
	JSONRPCMessage,
	JSONRPCRequest,
	TransportSendOptions,
} from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_SERVER_INFO_META_KEY,
} from "./protocol";
import type {
	PendingExchange,
	PendingExchangeFirstEvent,
	StatelessMcpTransportContext,
} from "./transport-internal";
import type { McpResultCacheHint } from "./transport-options";
import { encodeSseMessage } from "./transport-protocol";

/**
 * SEP-2549 result-level hint marker. A handler that wants a per-RESULT
 * `ttlMs`/`cacheScope` different from the per-method default attaches a
 * (partial) {@link McpResultCacheHint} under `_meta["tedix/cacheHint"]`.
 * `decorateResponse` consumes (strips) the marker and emits its valid fields
 * in place of the method hint's, per field.
 *
 * The marker rides `_meta` rather than top-level result fields because the
 * SDK's 2026-07-28 encode seam zero-fills `ttlMs`/`cacheScope` on cacheable
 * results before this transport sees them — a top-level field cannot
 * distinguish a handler-authored value from that fill.
 */
export const MCP_RESULT_CACHE_HINT_META_KEY = "tedix/cacheHint";

function parseResultCacheHintMarker(
	raw: unknown,
): Partial<McpResultCacheHint> | undefined {
	if (!isRecord(raw)) return undefined;
	const hint: Partial<McpResultCacheHint> = {};
	if (
		typeof raw.ttlMs === "number" &&
		Number.isInteger(raw.ttlMs) &&
		raw.ttlMs >= 0
	) {
		hint.ttlMs = raw.ttlMs;
	}
	if (raw.cacheScope === "public" || raw.cacheScope === "private") {
		hint.cacheScope = raw.cacheScope;
	}
	return hint.ttlMs !== undefined || hint.cacheScope !== undefined
		? hint
		: undefined;
}

export function retireExchange(
	transport: StatelessMcpTransportContext,
	id: string | number,
	exchange: PendingExchange,
): void {
	transport.pending.delete(id);
	if (exchange.unanswered) clearTimeout(exchange.unanswered);
	exchange.removeAbortListener();
}

/**
 * Called by the SDK Server when it produces a response/error or a
 * request-related notification. A related notification promotes that POST
 * to an SSE response; the stream closes with the final JSON-RPC response.
 * Notifications without `relatedRequestId` remain standalone and are
 * dropped because this stateless transport has no independent push channel.
 */
export async function sendTransportMessage(
	transport: StatelessMcpTransportContext,
	message: JSONRPCMessage,
	options?: TransportSendOptions,
): Promise<void> {
	const id =
		isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)
			? (message as { id: string | number }).id
			: options?.relatedRequestId;
	if (id === undefined) return; // standalone notification, drop
	const exchange = transport.pending.get(id);
	if (!exchange) return; // unknown id, drop

	if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
		exchange.response = decorateResponse(transport, exchange.request, message);
		retireExchange(transport, id, exchange);
		if (exchange.controller) {
			exchange.controller.enqueue(encodeSseMessage(exchange.response));
			exchange.controller.close();
		}
		settleFirst(exchange, "response");
		return;
	}

	// Request-scoped SSE carries notifications, not a bidirectional protocol
	// session. Server-to-client JSON-RPC requests (elicitation/sampling/etc.)
	// remain unsupported here and must use MRTR on modern mounts.
	if (isJSONRPCRequest(message)) return;

	exchange.notifications.push(message);
	armUnansweredTimeout(transport, id, exchange);
	flushPendingNotifications(exchange);
	settleFirst(exchange, "notification");
}

export function settleFirst(
	exchange: PendingExchange,
	event: PendingExchangeFirstEvent,
): void {
	if (exchange.firstSettled) return;
	exchange.firstSettled = true;
	exchange.resolveFirst(event);
}

export function flushPendingNotifications(exchange: PendingExchange): void {
	if (!exchange.controller) return;
	for (const notification of exchange.notifications.splice(0)) {
		exchange.controller.enqueue(encodeSseMessage(notification));
	}
}

export function armUnansweredTimeout(
	transport: StatelessMcpTransportContext,
	id: string | number,
	exchange: PendingExchange,
): void {
	if (exchange.unanswered) clearTimeout(exchange.unanswered);
	const params = exchange.request.params;
	const configured =
		exchange.request.method === "tools/call" &&
		isRecord(params) &&
		typeof params.name === "string"
			? transport.toolResponseTimeoutMs?.(
					params.name,
					isRecord(params.arguments) ? params.arguments : undefined,
				)
			: undefined;
	const timeoutMs =
		typeof configured === "number" &&
		Number.isFinite(configured) &&
		configured > 0
			? Math.max(transport.unansweredTimeoutMs, configured)
			: transport.unansweredTimeoutMs;
	exchange.unanswered = setTimeout(() => {
		if (transport.pending.get(id) !== exchange) return;
		exchange.response = decorateResponse(transport, exchange.request, {
			jsonrpc: "2.0",
			id: exchange.request.id,
			error: {
				code: -32_603,
				message: `Response timed out for ${exchange.request.method}; execution outcome is unknown. Read back state before retrying.`,
				data: {
					reason: "response_timeout",
					timeoutMs,
					executionOutcome: "unknown",
				},
			},
		} as JSONRPCMessage);
		retireExchange(transport, id, exchange);
		if (exchange.controller) {
			exchange.controller.enqueue(encodeSseMessage(exchange.response));
			exchange.controller.close();
		}
		settleFirst(exchange, "response");
	}, timeoutMs);
}

export function decorateResponse(
	transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
	response: JSONRPCMessage,
): JSONRPCMessage {
	const next = transport.resultTransform
		? transport.resultTransform({ request, response })
		: response;
	if (isJSONRPCErrorResponse(next)) {
		const sdkPrefix = `MCP error ${next.error.code}: `;
		if (next.error.message.startsWith(sdkPrefix)) {
			return {
				...next,
				error: {
					...next.error,
					message: next.error.message.slice(sdkPrefix.length),
				},
			};
		}
		return next;
	}
	if (!isJSONRPCResultResponse(next)) return next;
	if (!isRecord(next.result)) return next;

	let result: Record<string, unknown> = next.result;

	// Consume (always strip) the result-level SEP-2549 hint marker, whether
	// or not the method is cacheable — it is transport plumbing, never wire
	// payload.
	let resultHint: Partial<McpResultCacheHint> | undefined;
	const meta = isRecord(result._meta) ? result._meta : undefined;
	if (meta && MCP_RESULT_CACHE_HINT_META_KEY in meta) {
		resultHint = parseResultCacheHintMarker(
			meta[MCP_RESULT_CACHE_HINT_META_KEY],
		);
		const { [MCP_RESULT_CACHE_HINT_META_KEY]: _marker, ...restMeta } = meta;
		if (Object.keys(restMeta).length > 0) {
			result = { ...result, _meta: restMeta };
		} else {
			const { _meta: _dropped, ...rest } = result;
			result = rest;
		}
	}

	if (typeof result.resultType !== "string") {
		result = { resultType: "complete", ...result };
	}

	const cacheHint = transport.cacheHints[request.method];
	if (cacheHint) {
		// Per-field precedence: a valid handler-supplied marker field wins over
		// the per-method hint (`ttlMs: 0` is a legitimate "immediately stale").
		result = {
			...result,
			ttlMs: resultHint?.ttlMs ?? cacheHint.ttlMs,
			cacheScope: resultHint?.cacheScope ?? cacheHint.cacheScope,
		};
	}

	const requestMeta = isRecord(request.params)
		? request.params._meta
		: undefined;
	const isModernRequest =
		isRecord(requestMeta) &&
		requestMeta[MCP_PROTOCOL_VERSION_META_KEY] === MCP_MODERN_PROTOCOL_VERSION;
	if (isModernRequest && transport.discover?.serverInfo) {
		const responseMeta = isRecord(result._meta) ? result._meta : {};
		result = {
			...result,
			_meta: {
				...responseMeta,
				// Transport identity wins after the application result transform so a
				// handler cannot spoof the server that produced this result.
				[MCP_SERVER_INFO_META_KEY]: transport.discover.serverInfo,
			},
		};
	}

	return { ...next, result };
}
