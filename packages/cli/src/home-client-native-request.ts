import type {
	JSONRPCMessage,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_CLIENT_INFO_META_KEY,
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_NAME_REQUIRED_METHODS,
	MCP_NAME_HEADER,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_TASKS_EXTENSION,
	mcpRequestTargetName,
} from "@tedix/mcp-shared/protocol";
import { emitDispatchReadPhase } from "./dispatch-read-trace";
import type { NativeCallScope } from "./home-client-native-scope";
import type {
	McpCallOptions,
	TedixHomeClientOptions,
} from "./home-client-options";
import {
	CLI_CLIENT_CAPABILITIES,
	CLI_CLIENT_INFO,
	createCliRequestTrace,
	traceCliRequestError,
} from "./home-client-request";
import { resolveCliTaskInputResponses } from "./home-elicitation";
import { parseMcpResponsePayload } from "./home-payload";

export async function rawModernRequest(
	context: {
		options: Pick<TedixHomeClientOptions, "headers" | "url">;
		fetch: NonNullable<TedixHomeClientOptions["fetch"]>;
		transport: StreamableHTTPClientTransport | undefined;
		nativeScopes: Map<string, NativeCallScope>;
		sendTransportRequest: (
			request: JSONRPCMessage,
			headers: Record<string, string>,
			signal?: AbortSignal,
			allowAuthRetry?: boolean,
			scope?: NativeCallScope,
		) => Promise<unknown>;
		releaseNativeResumption: (requestId: string) => void;
	},
	method: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
	scope?: NativeCallScope,
	extraHeaders: Record<string, string> = {},
): Promise<unknown> {
	scope?.guard();
	const target = mcpRequestTargetName(method, params);
	if (MCP_NAME_REQUIRED_METHODS.has(method) && !target) {
		throw new Error(`${method} requires a request target`);
	}
	const trace = createCliRequestTrace(context.options.headers, params._meta);
	const request = {
		jsonrpc: "2.0" as const,
		id: crypto.randomUUID(),
		method,
		params: {
			...params,
			_meta: {
				...trace.meta,
				[MCP_PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
				[MCP_CLIENT_INFO_META_KEY]: CLI_CLIENT_INFO,
				// `tedix mcp call` callers may declare their own capabilities, for
				// example URL-only or empty elicitation, to exercise the server.
				[MCP_CLIENT_CAPABILITIES_META_KEY]: Object.hasOwn(
					trace.meta,
					MCP_CLIENT_CAPABILITIES_META_KEY,
				)
					? trace.meta[MCP_CLIENT_CAPABILITIES_META_KEY]
					: CLI_CLIENT_CAPABILITIES,
			},
		},
	};
	const requestHeaders = {
		...extraHeaders,
		...trace.headers,
		[MCP_METHOD_HEADER]: method,
		...(target ? { [MCP_NAME_HEADER]: target } : {}),
		[MCP_PROTOCOL_VERSION_HEADER]: MCP_MODERN_PROTOCOL_VERSION,
	};
	try {
		if (context.transport) {
			if (scope) context.nativeScopes.set(String(request.id), scope);
			try {
				const result = await context.sendTransportRequest(
					request,
					requestHeaders,
					signal,
					true,
					scope,
				);
				emitDispatchReadPhase("native-response", {
					traceId: trace.traceId,
					requestId: String(request.id),
				});
				return result;
			} finally {
				context.nativeScopes.delete(String(request.id));
				context.releaseNativeResumption(String(request.id));
			}
		}
		const fetching = context.fetch(context.options.url, {
			method: "POST",
			headers: {
				...requestHeaders,
				"Accept-Encoding": "identity",
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(request),
			signal,
		});
		const response = scope ? await scope.receive(fetching) : await fetching;
		const reading = response.text();
		const text = scope ? await scope.wait(reading) : await reading;
		emitDispatchReadPhase("native-response", {
			traceId: trace.traceId,
			requestId: String(request.id),
		});
		let payload: { error?: unknown; result?: unknown };
		try {
			payload = parseMcpResponsePayload(text, method);
		} catch (error) {
			if (!response.ok) {
				throw new Error(
					`MCP ${method} failed (${response.status}): ${text.slice(0, 500)}`,
					{ cause: error },
				);
			}
			throw error;
		}
		if (payload.error !== undefined) {
			throw new Error(`MCP ${method} error: ${JSON.stringify(payload.error)}`);
		}
		if (!response.ok) {
			throw new Error(
				`MCP ${method} failed (${response.status}): ${text.slice(0, 500)}`,
			);
		}
		return payload.result;
	} catch (error) {
		// Preserve auth/retry classification. Add only the validated trace identifier,
		// never request headers, URLs, credentials, or tool arguments.
		throw traceCliRequestError(error, method, trace.traceId);
	}
}

const MAX_SYNC_INPUT_ROUNDS = 8;

export async function modernToolCallRounds(
	rawModernRequest: (
		method: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		scope?: NativeCallScope,
	) => Promise<unknown>,
	toolName: string,
	args: Record<string, unknown>,
	options: McpCallOptions,
	protocol: { supportsTasks: boolean },
	scope?: NativeCallScope,
): Promise<unknown> {
	let params: Record<string, unknown> = {
		name: toolName,
		arguments: args,
	};
	let result: unknown;
	for (let round = 0; round <= MAX_SYNC_INPUT_ROUNDS; round++) {
		result = await rawModernRequest(
			"tools/call",
			params,
			options.signal,
			scope,
		);
		if (!isRecord(result) || result.resultType !== "input_required") {
			if (
				isRecord(result) &&
				result.resultType === "task" &&
				!protocol.supportsTasks
			) {
				throw new Error(
					`MCP gateway returned a Task without advertising ${MCP_TASKS_EXTENSION}`,
				);
			}
			return result;
		}
		const inputRequests = isRecord(result.inputRequests)
			? result.inputRequests
			: {};
		const inputResponses = resolveCliTaskInputResponses(
			options.destructiveApprovalReason,
			inputRequests,
		);
		if (!inputResponses || round === MAX_SYNC_INPUT_ROUNDS) return result;
		params = {
			...params,
			inputResponses,
			...(result.requestState !== undefined
				? { requestState: result.requestState }
				: {}),
		};
	}
	return result;
}
