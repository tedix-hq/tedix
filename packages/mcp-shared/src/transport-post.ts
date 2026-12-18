import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import {
	isInitializeRequest,
	isJSONRPCErrorResponse,
	isJSONRPCRequest,
	isJSONRPCResultResponse,
	isJsonContentType,
} from "@modelcontextprotocol/server";
import type {
	JSONRPCMessage,
	JSONRPCRequest,
	TransportSendOptions,
} from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_TASK_METHOD_SET,
	MCP_MODERN_PROTOCOL_VERSION as MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_SERVER_INFO_META_KEY,
} from "./protocol";
import {
	ERR_MISSING_REQUIRED_CLIENT_CAPABILITY,
	corsHeaders,
	encodeSseMessage,
	rpcError,
} from "./transport-protocol";
import {
	readBoundedRequestBody,
	requestBodyTooLargeResponse,
} from "./transport-body";
import type { McpResultCacheHint } from "./transport-options";
import { handleTaskRequest } from "./transport-tasks";
import {
	handleCompletionRequest,
	handleDirectoryReadRequest,
	handleSubscriptionsListen,
} from "./transport-requests";
import {
	normalizeCanonicalMrtrRetry,
	validateInboundParamHeaders,
	validateModernRequest,
	validateProtocolVersion,
	validateRequestProtocolVersion,
} from "./transport-validation";
import type {
	PendingExchange,
	PendingExchangeFirstEvent,
	StatelessMcpTransportContext,
} from "./transport-internal";

const COMPLETION_METHOD = "completion/complete";
const DIRECTORY_READ_METHOD = "resources/directory/read";
const SUBSCRIPTIONS_LISTEN_METHOD = "subscriptions/listen";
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

export async function handlePost(
	transport: StatelessMcpTransportContext,
	request: Request,
): Promise<Response> {
	// Content negotiation
	const accept = request.headers.get("Accept") ?? "";
	if (
		!accept.includes("application/json") ||
		!accept.includes("text/event-stream")
	) {
		return rpcError(
			406,
			-32_000,
			"Not Acceptable: Client must accept both application/json and text/event-stream",
			transport.cors,
		);
	}
	if (!isJsonContentType(request.headers.get("Content-Type"))) {
		return rpcError(
			415,
			-32_000,
			"Unsupported Media Type: Content-Type must be application/json",
			transport.cors,
		);
	}

	// Parse body only after the bounded read; the SDK applies this same 4 MiB
	// limit on SDK-owned paths, but this extension transport owns its parser.
	let raw: unknown;
	try {
		const body = await readBoundedRequestBody(request);
		if (body.tooLarge) {
			return requestBodyTooLargeResponse(transport.cors);
		}
		raw = JSON.parse(body.text);
	} catch {
		return rpcError(400, -32_700, "Parse error: Invalid JSON", transport.cors);
	}

	if (Array.isArray(raw)) {
		return rpcError(
			400,
			-32_600,
			"Invalid Request: JSON-RPC batches are not supported",
			transport.cors,
		);
	}

	let messages: JSONRPCMessage[];
	try {
		messages = [JSONRPCMessageSchema.parse(raw)];
	} catch {
		return rpcError(400, -32_600, "Invalid Request", transport.cors);
	}

	// Initialize request rules
	const initRequests = messages.filter(isInitializeRequest);
	if (initRequests.length > 1) {
		return rpcError(
			400,
			-32_600,
			"Invalid Request: Only one initialization request is allowed",
			transport.cors,
		);
	}

	// Modern (2026-07-28) request binding. Batches are already rejected, so
	// there is at most one request-bearing message per POST to validate.
	const requests = messages.filter(isJSONRPCRequest);
	const onlyRequest = requests.length === 1 ? requests[0] : undefined;

	// Protocol version — checked AFTER body parse so the JSON-RPC error can
	// echo the request id (SEP-2575 `http-server-error-jsonrpc-id`) instead
	// of `id: null`.
	const versionError = validateProtocolVersion(
		transport,
		request,
		onlyRequest?.id,
	);
	if (versionError) return versionError;

	if (onlyRequest) {
		const modernError = validateModernRequest(transport, request, onlyRequest);
		if (modernError) return modernError;
		const versionMismatch = validateRequestProtocolVersion(
			transport,
			request,
			onlyRequest,
		);
		if (versionMismatch) return versionMismatch;
		const paramError = validateInboundParamHeaders(
			transport,
			request,
			onlyRequest,
		);
		if (paramError) return paramError;
	}

	// No requests (only notification/response) → 202 No Content
	if (requests.length === 0) {
		for (const m of messages) transport.onmessage?.(m, { request });
		return new Response(null, {
			status: 202,
			headers: corsHeaders(transport.cors, false),
		});
	}

	// Register resolvers, emit messages, await all responses
	const responses = await Promise.all(
		requests.map((req) => {
			if (req.method === "server/discover" && transport.discover) {
				return Promise.resolve(
					decorateResponse(transport, req, {
						jsonrpc: "2.0",
						id: req.id,
						result: {
							resultType: "complete",
							supportedVersions: transport.supportedVersions(),
							capabilities: transport.discoveryCapabilities(),
							...(transport.discover.instructions
								? { instructions: transport.discover.instructions }
								: {}),
						},
					}),
				);
			}
			if (MCP_TASK_METHOD_SET.has(req.method)) {
				return Promise.resolve(handleTaskRequest(transport, req));
			}
			if (req.method === COMPLETION_METHOD) {
				return handleCompletionRequest(transport, req);
			}
			if (req.method === DIRECTORY_READ_METHOD) {
				return handleDirectoryReadRequest(transport, req).then((message) =>
					decorateResponse(transport, req, message),
				);
			}
			if (req.method === SUBSCRIPTIONS_LISTEN_METHOD) {
				return Promise.resolve(handleSubscriptionsListen(transport, req));
			}
			const reqId = (req as { id: string | number }).id;

			// Without a connected server, no method can be dispatched. Once
			// dispatched, only the server can establish MethodNotFound; a
			// response deadline cannot distinguish a slow handler from a lost reply.
			if (!transport.onmessage) {
				transport.pending.delete(reqId);
				return Promise.resolve(
					decorateResponse(transport, req, {
						jsonrpc: "2.0",
						id: req.id,
						error: {
							code: -32_601,
							message: `Method not found: ${req.method}`,
						},
					} as JSONRPCMessage),
				);
			}

			let resolveFirst: (event: PendingExchangeFirstEvent) => void = () => {};
			const firstEvent = new Promise<PendingExchangeFirstEvent>((resolve) => {
				resolveFirst = resolve;
			});
			const disconnect = new AbortController();
			const signal = AbortSignal.any([request.signal, disconnect.signal]);
			if (signal.aborted) return new Response(null, { status: 499 });
			// This transport serves one POST. Closing its SDK connection
			// aborts the active handler's mcpReq.signal.
			const onAbort = () => void transport.close();
			const exchange: PendingExchange = {
				request: req,
				disconnect,
				removeAbortListener: () => signal.removeEventListener("abort", onAbort),
				resolveFirst,
				firstSettled: false,
				notifications: [],
			};
			transport.pending.set(reqId, exchange);
			signal.addEventListener("abort", onAbort, { once: true });
			// Bound response inactivity, not execution. A slow handler may still
			// finish after this timeout; never classify that as a missing method.
			armUnansweredTimeout(transport, reqId, exchange);

			transport.onmessage(normalizeCanonicalMrtrRetry(req), {
				request,
			});
			return firstEvent.then((event) => {
				if (signal.aborted || event === "cancelled") {
					return new Response(null, { status: 499 });
				}
				if (event === "response") {
					if (!exchange.response) {
						throw new Error("MCP exchange settled without a response");
					}
					return exchange.response;
				}

				const stream = new ReadableStream<Uint8Array>({
					start: (controller) => {
						exchange.controller = controller;
						flushPendingNotifications(exchange);
						if (exchange.response) {
							controller.enqueue(encodeSseMessage(exchange.response));
							controller.close();
						}
					},
					cancel: (reason) => {
						exchange.controller = undefined;
						disconnect.abort(reason);
					},
				});
				return new Response(stream, {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						"Cache-Control": "private, no-store, no-transform",
						"X-Accel-Buffering": "no",
						...corsHeaders(transport.cors, false),
					},
				});
			});
		}),
	);

	// Also dispatch any non-request messages (notifications)
	for (const m of messages) {
		if (!isJSONRPCRequest(m)) transport.onmessage?.(m, { request });
	}

	const streamed = responses.find(
		(response): response is Response => response instanceof Response,
	);
	if (streamed) return streamed;

	const responseMessages = responses as JSONRPCMessage[];
	const body =
		responseMessages.length === 1 ? responseMessages[0] : responseMessages;
	// In-band JSON-RPC errors ride HTTP 200 — with two exceptions:
	// MissingRequiredClientCapability (-32021), whose 400 the spec mandates
	// per-error with no origin condition (SDK v2 parity): even the
	// post-dispatch tasks-extension poll gate answers 400 while the response
	// is uncommitted (request-scoped SSE starts only after a notification); and
	// method-not-found (-32601) for MODERN-classified callers, which the
	// spec maps to HTTP 404 (body unchanged). Legacy callers keep 200.
	const single =
		responseMessages.length === 1 ? responseMessages[0] : undefined;
	let status = 200;
	if (single && isJSONRPCErrorResponse(single)) {
		if (single.error.code === ERR_MISSING_REQUIRED_CLIENT_CAPABILITY) {
			status = 400;
		} else if (
			single.error.code === -32_601 &&
			request.headers.get(MCP_PROTOCOL_VERSION_HEADER) ===
				MODERN_PROTOCOL_VERSION
		) {
			status = 404;
		}
	}
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			// Explicit, not just absent: every JSON-RPC result (tools/list,
			// resources/list, etc.) is per-caller-scope. Never let Workers
			// Cache's edge tier (apps/mcp wrangler.jsonc `cache.enabled`) store
			// this across callers/orgs — only the `.well-known/*` discovery
			// routes, which are provably scope-invariant, opt in.
			"Cache-Control": "private, no-store",
			...corsHeaders(transport.cors, false),
		},
	});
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
		requestMeta[MCP_PROTOCOL_VERSION_META_KEY] === MODERN_PROTOCOL_VERSION;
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
