import {
	type JSONRPCMessage,
	InsufficientScopeError,
	type StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { NativeCallScope } from "./home-client-native-scope";
import type { TedixHomeClientOptions } from "./home-client-options";

export async function sendTransportRequest(
	context: {
		transport: StreamableHTTPClientTransport | undefined;
		startTransport: () => Promise<void>;
		pendingTransport: Map<
			string,
			{ resolve: (payload: { error?: unknown; result?: unknown }) => void }
		>;
		registerNativeResumption: (
			requestId: string,
			token: string,
			scope?: NativeCallScope,
		) => void;
		oauthProvider: TedixHomeClientOptions["oauthProvider"];
		runOAuthTransaction: (operation: () => Promise<void>) => Promise<void>;
		sendTransportRequest: (
			request: JSONRPCMessage,
			headers: Record<string, string>,
			signal?: AbortSignal,
			allowAuthRetry?: boolean,
			scope?: NativeCallScope,
		) => Promise<unknown>;
	},
	request: JSONRPCMessage,
	headers: Record<string, string>,
	signal?: AbortSignal,
	allowAuthRetry = true,
	scope?: NativeCallScope,
): Promise<unknown> {
	const transport = context.transport;
	if (!transport || !("id" in request) || request.id === undefined) {
		throw new Error("SDK MCP transport is not available");
	}
	const transportStarted = context.startTransport();
	if (scope) await scope.wait(transportStarted);
	else await transportStarted;
	const key = String(request.id);
	signal?.throwIfAborted();
	let onAbort = () => {};
	const response = new Promise<{ error?: unknown; result?: unknown }>(
		(resolve) => {
			context.pendingTransport.set(key, { resolve });
			onAbort = () =>
				resolve({
					error: signal?.reason ?? new DOMException("Aborted", "AbortError"),
				});
			signal?.addEventListener("abort", onAbort, { once: true });
		},
	);
	try {
		try {
			const sending = transport.send(request, {
				headers,
				...(signal ? { requestSignal: signal } : {}),
				onresumptiontoken: (token: string) => {
					signal?.throwIfAborted();
					scope?.guard();
					context.registerNativeResumption(String(request.id), token, scope);
				},
			});
			if (scope) await scope.wait(sending);
			else await sending;
		} catch (error) {
			context.pendingTransport.delete(key);
			if (
				!scope &&
				allowAuthRetry &&
				error instanceof InsufficientScopeError &&
				error.requiredScope &&
				context.oauthProvider?.authorizeScopeChallenge
			) {
				const provider = context.oauthProvider;
				const scope = error.requiredScope;
				await context.runOAuthTransaction(() =>
					provider.authorizeScopeChallenge!(scope),
				);
				return context.sendTransportRequest(request, headers, signal, false);
			}
			throw error;
		}
		const payload = scope ? await scope.wait(response) : await response;
		if (payload.error instanceof Error) throw payload.error;
		if (payload.error !== undefined) {
			throw new Error(`MCP request error: ${JSON.stringify(payload.error)}`);
		}
		return payload.result;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		context.pendingTransport.delete(key);
	}
}

export function registerNativeResumption(
	nativeResumptionTokens: Map<string, string>,
	nativeResumptions: Map<string, Map<string, NativeCallScope | undefined>>,
	releaseNativeResumption: (requestId: string) => void,
	requestId: string,
	token: string,
	scope?: NativeCallScope,
): void {
	// Keep only the latest SDK-issued token for each request. No live owner
	// is evicted when the finite connection registration limit is reached.
	if (
		!nativeResumptionTokens.has(requestId) &&
		nativeResumptionTokens.size >= 64
	) {
		const error = new Error("Native SSE active resumption limit exceeded");
		scope?.abort(error);
		throw error;
	}
	releaseNativeResumption(requestId);
	const owners =
		nativeResumptions.get(token) ??
		new Map<string, NativeCallScope | undefined>();
	owners.set(requestId, scope);
	nativeResumptions.set(token, owners);
	nativeResumptionTokens.set(requestId, token);
}
