import { CLI_VERSION } from "./shared";
import {
	CLI_CLIENT_CAPABILITIES,
	CLI_CLIENT_INFO,
	NativeCallScope,
	rawModernRequest,
	sendTransportRequest,
	modernToolCallRounds,
	registerNativeResumption,
} from "./home-client-native-scope";
import {
	eventStreamFrame,
	type ChannelSubscription,
	type EventStreamFrame,
} from "./event-channel";
import { isRateLimitError, rateLimitRetryAfterMs } from "./home-rate-limit";
import {
	extractWWWAuthenticateParams,
	type JSONRPCMessage,
	type OAuthClientProvider,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_CLIENT_INFO_META_KEY,
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import {
	formatTraceparent,
	parseTraceparentTraceId,
	resolveInboundTracestate,
} from "@tedix/mcp-shared/trace-context";
import { type DiscoveryCache, isStaleDiscoveryError } from "./discovery-cache";
import { isConnectionError } from "./operator/runtime-errors";
import { retryRateLimitedPosts } from "./gateway-retry";
import {
	type SessionRefreshOutcome,
	sessionRefreshDeferralMessage,
} from "./stored-session-renewal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	gatewayTrafficFetch,
	cliTrafficComponent,
	type CliTrafficComponent,
} from "./gateway-traffic";
import type { McpCallOptions } from "./home-client";

type FetchLike = (
	...args: Parameters<typeof fetch>
) => ReturnType<typeof fetch>;

/** One request-local receipt shared by HTTP and MCP SEP-414 metadata. */
export function createCliRequestTrace(
	inputHeaders: Record<string, string>,
	inputMeta?: unknown,
): {
	traceId: string;
	headers: Record<string, string>;
	meta: Record<string, unknown>;
} {
	const headers = new Headers(inputHeaders);
	const meta = isRecord(inputMeta) ? inputMeta : {};
	const validParent = (value: unknown): string | undefined => {
		if (typeof value !== "string") return undefined;
		const parent = value.trim().toLowerCase();
		return parseTraceparentTraceId(parent) &&
			parent.split("-")[2] !== "0000000000000000"
			? parent
			: undefined;
	};
	const parent =
		validParent(headers.get("traceparent")) ?? validParent(meta.traceparent);
	const legacyId = headers.get("x-trace-id") ?? headers.get("x-tedix-trace-id");
	const legacyParent =
		legacyId &&
		/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(
			legacyId,
		)
			? formatTraceparent(legacyId)
			: null;
	const traceId =
		(parent && parseTraceparentTraceId(parent)) ||
		parseTraceparentTraceId(legacyParent) ||
		crypto.randomUUID();
	const traceparent = parent ?? formatTraceparent(traceId)!;
	const tracestate = resolveInboundTracestate(headers, meta);
	headers.set("traceparent", traceparent);
	headers.set("x-trace-id", traceId);
	headers.set("x-tedix-trace-id", traceId);
	if (tracestate) headers.set("tracestate", tracestate);
	return {
		traceId,
		headers: Object.fromEntries(headers.entries()),
		meta: { ...meta, traceparent, ...(tracestate ? { tracestate } : {}) },
	};
}

/** Minimal MCP client surface the home client depends on (test seam). */
export interface McpClientLike {
	callTool(
		params: {
			name: string;
			arguments: Record<string, unknown>;
		},
		options: {
			resetTimeoutOnProgress: boolean;
			signal?: AbortSignal;
			timeout: number;
		},
	): Promise<unknown>;
	close(): Promise<void>;
}

export interface TedixHomeClientOptions {
	/** Override how the MCP connection is established (tests inject a fake). */
	connect?: () => Promise<McpClientLike>;
	/** Override raw modern Task requests (tests inject a fake). */
	fetch?: FetchLike;
	trafficComponent?: CliTrafficComponent;
	/** Resolve current credentials before each request, including long-command polls. */
	credentialProvider?: () => Promise<Record<string, string>>;
	headers: Record<string, string>;
	oauthProvider?: OAuthClientProvider & {
		requestAccessToken?: () => Promise<string | undefined>;
		authorizeInteractive?: (
			options: Parameters<
				typeof import("@modelcontextprotocol/client").auth
			>[1],
		) => Promise<void>;
		/**
		 * Renew the session from its refresh token. Duck-typed rather than importing
		 * WorkspaceOAuthProvider so the transport keeps no dependency on the
		 * concrete credential store.
		 */
		refreshSession?: (
			rejectedAccessToken?: string,
		) => Promise<SessionRefreshOutcome>;
		authorizeScopeChallenge?: (requiredScope: string) => Promise<void>;
	};
	timeoutMs?: number;
	url: string;
	/** Reuse a recent `server/discover` answer across CLI processes. */
	discoveryCache?: DiscoveryCache;
	/** Lease renewal can skip the cross-process cooldown and honor its own Retry-After. */
	skipSharedGatewayCooldown?: boolean;
}

export class HomeClientTransport {
	readonly #options: Required<
		Pick<TedixHomeClientOptions, "timeoutMs" | "url">
	> &
		Pick<TedixHomeClientOptions, "headers">;

	readonly #connectFn: (() => Promise<McpClientLike>) | undefined;
	readonly #fetch: FetchLike;
	readonly #oauthProvider: TedixHomeClientOptions["oauthProvider"];
	readonly #transport: StreamableHTTPClientTransport | undefined;
	readonly #nativeScopes = new Map<string, NativeCallScope>();
	readonly #onSend = new WeakMap<AbortSignal, () => void>();
	readonly #nativeResumptionTokens = new Map<string, string>();
	readonly #nativeResumptions = new Map<
		string,
		Map<string, NativeCallScope | undefined>
	>();
	#transportStarted: Promise<void> | undefined;
	#oauthFlow: Promise<void> | undefined;
	#pendingTransport = new Map<
		string,
		{ resolve: (payload: { error?: unknown; result?: unknown }) => void }
	>();
	#modernDiscovery: Promise<{ supportsTasks: boolean }> | undefined;
	#discoveryCache: DiscoveryCache | undefined;
	#discoveryFromCache = false;
	#nativeProtocols = new WeakMap<object, { supportsTasks: boolean }>();

	constructor(options: TedixHomeClientOptions) {
		// The local MCP edge resolves the app from the host. Supply X-Tedix-Host
		// for loopback URLs unless the caller already set it.
		// A client keeps its selected gateway binding; caller mutation cannot retarget it.
		let headers: Readonly<Record<string, string>> = Object.freeze({
			...options.headers,
			"x-tedix-component": cliTrafficComponent(options.trafficComponent),
			"x-tedix-cli-version": CLI_VERSION,
		});
		try {
			const host = new URL(options.url).hostname;
			if (
				(host === "localhost" || host === "127.0.0.1") &&
				!headers["X-Tedix-Host"]
			) {
				headers = {
					...headers,
					"X-Tedix-Host": "tedix-unified.mcp.tedix.tech",
				};
			}
		} catch {
			// Malformed URL — let the transport surface the real error.
		}
		this.#options = {
			headers,
			timeoutMs: options.timeoutMs ?? 180_000,
			url: options.url,
		};
		const fetcher =
			options.fetch ??
			gatewayTrafficFetch(fetch, options.trafficComponent, {
				url: options.url,
			});
		this.#fetch = retryRateLimitedPosts(
			async (input, init) => {
				const signal = init?.signal;
				if (options.credentialProvider) {
					signal?.throwIfAborted();
					const credentials = await options.credentialProvider();
					signal?.throwIfAborted();
					const headers = new Headers(init?.headers);
					headers.delete("Authorization");
					headers.delete("X-API-Key");
					for (const [name, value] of Object.entries(credentials))
						headers.set(name, value);
					init = { ...init, headers };
				}
				if (signal) {
					const start = this.#onSend.get(signal);
					if (start) {
						this.#onSend.delete(signal);
						start();
					}
				}
				return fetcher(input, init);
			},
			options.skipSharedGatewayCooldown ? { cooldown: null } : undefined,
		);
		this.#discoveryCache = options.discoveryCache;
		this.#oauthProvider = options.oauthProvider;
		const rejectedTokens = new WeakMap<Response, string>();
		this.#transport = options.oauthProvider
			? new StreamableHTTPClientTransport(new URL(this.#options.url), {
					authProvider: {
						token: () => this.#requestAccessToken(),
						onUnauthorized: async ({ response, serverUrl, fetchFn }) => {
							// Own the entire transaction, including verifier creation, not
							// just the callback. Parallel pollers must never run auth twice.
							await this.#runOAuthTransaction(async () => {
								const provider = options.oauthProvider!;
								const tokens = await provider.tokens();
								const challenge = extractWWWAuthenticateParams(response);
								if (tokens?.refresh_token && provider.refreshSession) {
									const outcome = await provider.refreshSession(
										challenge.error === "invalid_token"
											? rejectedTokens.get(response)
											: undefined,
									);
									if (outcome === "refreshed" || outcome === "not-needed")
										return;
									const deferral = sessionRefreshDeferralMessage(outcome);
									if (deferral) throw new Error(deferral);
									throw new Error(
										outcome === "invalidated"
											? "Stored session is invalidated."
											: `Stored session could not be refreshed (${outcome}). Run \`tedix login\` to re-authenticate, then resume the existing run.`,
									);
								}
								if (challenge.error === "invalid_token")
									throw new Error(
										"Access token rejected. Run `tedix login` to reconnect.",
									);
								const authOptions = { serverUrl, fetchFn, ...challenge };
								if (!provider.authorizeInteractive)
									throw new Error("OAuth interactive handler is unavailable");
								await provider.authorizeInteractive(authOptions);
							}, true);
						},
					},
					fetch: async (url, init) => {
						init?.signal?.throwIfAborted();
						let scope: NativeCallScope | undefined;
						if (typeof init?.body === "string") {
							try {
								scope = this.#nativeScopes.get(
									String(JSON.parse(init.body).id),
								);
							} catch {}
						}
						if (!scope && init?.method === "GET") {
							const token = new Headers(init.headers).get("last-event-id");
							const candidates = token
								? this.#nativeResumptions.get(token)
								: undefined;
							if (token && !candidates)
								throw new Error("Unknown native SSE resumption identity");
							if (candidates && candidates.size !== 1) {
								const error = new Error(
									"Ambiguous native SSE resumption identity",
								);
								for (const owner of candidates.values()) owner?.abort(error);
								throw error;
							}
							scope = candidates?.values().next().value;
						}
						const response = await (scope
							? scope.receive(
									this.#fetch(url, { ...init, signal: scope.signal }),
								)
							: this.#fetch(url, init));
						if (response.status === 401) {
							const authorization = new Headers(init?.headers).get(
								"Authorization",
							);
							if (authorization?.startsWith("Bearer "))
								rejectedTokens.set(response, authorization.slice(7));
						}
						return response;
					},
					onInsufficientScope: "throw",
				})
			: undefined;
		if (this.#transport) {
			this.#transport.onmessage = (message: JSONRPCMessage) => {
				if (!("id" in message) || message.id === undefined) return;
				const pending = this.#pendingTransport.get(String(message.id));
				if (!pending) return;
				this.#pendingTransport.delete(String(message.id));
				pending.resolve(
					"error" in message
						? { error: message.error }
						: { result: "result" in message ? message.result : undefined },
				);
			};
		}
		this.#connectFn = options.connect;
	}

	async #requestAccessToken(): Promise<string | undefined> {
		const provider = this.#oauthProvider;
		return provider?.requestAccessToken
			? provider.requestAccessToken()
			: (await provider?.tokens())?.access_token;
	}

	#runOAuthTransaction(
		operation: () => Promise<void>,
		join = false,
	): Promise<void> {
		if (join && this.#oauthFlow) return this.#oauthFlow;
		const flow = (this.#oauthFlow ?? Promise.resolve()).then(operation);
		const pending = flow.finally(() => {
			if (this.#oauthFlow === pending) this.#oauthFlow = undefined;
		});
		this.#oauthFlow = pending;
		return pending;
	}

	#client: McpClientLike | undefined;
	#connecting: Promise<McpClientLike> | undefined;
	// Bumped on every fresh connection. Lets a reconnect-once retry tell whether
	// a sibling concurrent call already reconnected (so it must not reset again).
	#generation = 0;
	// A gateway 429 applies to every read on this shared client, not only the
	// call that observed it. Hold subsequent read/list calls until retryAfter so
	// the run/event/panel pollers do not amplify one rejection into a retry storm.
	#readCooldownUntil = 0;
	#readCooldownWaiters = new Set<() => void>();

	async #waitForReadCooldown(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const delayMs = this.#readCooldownUntil - Date.now();
		if (delayMs <= 0) return;
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.#readCooldownWaiters.delete(finish);
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			const timer = setTimeout(finish, delayMs);
			timer.unref?.();
			this.#readCooldownWaiters.add(finish);
			signal?.addEventListener("abort", finish, { once: true });
		});
		signal?.throwIfAborted();
	}

	recordRateLimit(error: unknown): void {
		const retryMs = rateLimitRetryAfterMs(error);
		if (retryMs === null) return;
		this.#readCooldownUntil = Math.max(
			this.#readCooldownUntil,
			Date.now() + retryMs,
		);
	}

	#releaseNativeResumption(requestId: string): void {
		const token = this.#nativeResumptionTokens.get(requestId);
		if (token === undefined) return;
		this.#nativeResumptionTokens.delete(requestId);
		const owners = this.#nativeResumptions.get(token);
		owners?.delete(requestId);
		if (owners?.size === 0) this.#nativeResumptions.delete(token);
	}
	#registerNativeResumption(
		requestId: string,
		token: string,
		scope?: NativeCallScope,
	): void {
		return registerNativeResumption(
			this.#nativeResumptionTokens,
			this.#nativeResumptions,
			(requestId) => this.#releaseNativeResumption(requestId),
			requestId,
			token,
			scope,
		);
	}

	async rawModernRequest(
		method: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		scope?: NativeCallScope,
		extraHeaders: Record<string, string> = {},
	): Promise<unknown> {
		return rawModernRequest(
			{
				createCliRequestTrace,
				options: this.#options,
				fetch: this.#fetch,
				transport: this.#transport,
				nativeScopes: this.#nativeScopes,
				sendTransportRequest: (...args) => this.#sendTransportRequest(...args),
				releaseNativeResumption: (requestId) =>
					this.#releaseNativeResumption(requestId),
			},
			method,
			params,
			signal,
			scope,
			extraHeaders,
		);
	}

	async #sendTransportRequest(
		request: JSONRPCMessage,
		headers: Record<string, string>,
		signal?: AbortSignal,
		allowAuthRetry = true,
		scope?: NativeCallScope,
	): Promise<unknown> {
		return sendTransportRequest(
			{
				transport: this.#transport,
				startTransport: () =>
					(this.#transportStarted ??= this.#transport!.start()),
				pendingTransport: this.#pendingTransport,
				registerNativeResumption: (...args) =>
					this.#registerNativeResumption(...args),
				oauthProvider: this.#oauthProvider,
				runOAuthTransaction: (operation) =>
					this.#runOAuthTransaction(operation),
				sendTransportRequest: (...args) => this.#sendTransportRequest(...args),
			},
			request,
			headers,
			signal,
			allowAuthRetry,
			scope,
		);
	}

	async ensureModernProtocol(
		signal?: AbortSignal,
		scope?: NativeCallScope,
		sequence?: object,
	): Promise<{ supportsTasks: boolean }> {
		const discover = async () => {
			const cached = this.#discoveryCache?.read(this.#options.url);
			if (cached) {
				this.#discoveryFromCache = true;
				return cached;
			}
			const result = await this.rawModernRequest(
				"server/discover",
				{},
				signal,
				scope,
			);
			const versions = isRecord(result) ? result.supportedVersions : undefined;
			if (
				!Array.isArray(versions) ||
				!versions.includes(MCP_MODERN_PROTOCOL_VERSION)
			) {
				throw new Error(
					`MCP gateway does not advertise required protocol ${MCP_MODERN_PROTOCOL_VERSION}`,
				);
			}
			const capabilities = isRecord(result) ? result.capabilities : undefined;
			const extensions = isRecord(capabilities)
				? capabilities.extensions
				: undefined;
			const protocol = {
				supportsTasks:
					isRecord(extensions) && MCP_TASKS_EXTENSION in extensions,
			};
			this.#discoveryCache?.write(this.#options.url, protocol);
			return protocol;
		};
		if (scope) {
			scope.guard();
			const completed = sequence && this.#nativeProtocols.get(sequence);
			if (completed) return completed;
			// Never share a pending discovery tied to another caller's signal or budget.
			const protocol = await discover();
			scope.guard();
			if (sequence) this.#nativeProtocols.set(sequence, protocol);
			return protocol;
		}
		this.#modernDiscovery ??= discover();
		try {
			return await this.#modernDiscovery;
		} catch (error) {
			this.#modernDiscovery = undefined;
			throw error;
		}
	}

	async #rawModernToolCall(
		toolName: string,
		args: Record<string, unknown>,
		options: McpCallOptions,
		scope?: NativeCallScope,
	): Promise<unknown> {
		const protocol = await this.ensureModernProtocol(
			options.signal,
			scope,
			options.protocolSequence,
		);
		const { sendDeadline } = options;
		if (scope && sendDeadline)
			this.#onSend.set(scope.signal, () => scope.boundSend(sendDeadline()));
		try {
			return await this.#modernToolCallRounds(
				toolName,
				args,
				options,
				protocol,
				scope,
			);
		} catch (error) {
			// A reused discovery answer may be stale: rediscover on the next command.
			if (this.#discoveryFromCache && isStaleDiscoveryError(error))
				this.#discoveryCache?.forget(this.#options.url);
			throw error;
		}
	}

	async #modernToolCallRounds(
		toolName: string,
		args: Record<string, unknown>,
		options: McpCallOptions,
		protocol: { supportsTasks: boolean },
		scope?: NativeCallScope,
	): Promise<unknown> {
		return modernToolCallRounds(
			(...args) => this.rawModernRequest(...args),
			toolName,
			args,
			options,
			protocol,
			scope,
		);
	}

	async #getClient(): Promise<McpClientLike> {
		if (this.#client) return this.#client;
		if (!this.#connectFn) {
			throw new Error("No injected MCP client is configured");
		}
		if (!this.#connecting) {
			const connect = this.#connectFn;
			this.#connecting = (async () => {
				const client = await connect();
				// Assign client + bump generation together (no await between) so
				// #generation always identifies the current #client.
				this.#client = client;
				this.#generation++;
				return client;
			})();
		}
		try {
			return await this.#connecting;
		} finally {
			this.#connecting = undefined;
		}
	}

	async #resetClient(): Promise<void> {
		const client = this.#client;
		this.#client = undefined;
		if (client) await client.close().catch(() => {});
	}

	/** Tear down the shared MCP connection. Safe to call multiple times. */
	async close(): Promise<void> {
		// Ctrl-D/session teardown must not wait out a server-supplied 60s cooldown.
		this.#readCooldownUntil = 0;
		for (const release of [...this.#readCooldownWaiters]) release();
		await this.#transport?.close().catch(() => {});
		await this.#resetClient();
	}

	async rawCall(
		toolName: string,
		args: Record<string, unknown>,
		options: McpCallOptions = {},
		scope?: NativeCallScope,
	): Promise<unknown> {
		const retryable =
			options.retryable ??
			(toolName.includes("read_") || toolName.includes("list_"));
		options.signal?.throwIfAborted();
		if (retryable) await this.#waitForReadCooldown(options.signal);
		if (!this.#connectFn) {
			try {
				return await this.#rawModernToolCall(toolName, args, options, scope);
			} catch (error) {
				if (isRateLimitError(error)) {
					this.recordRateLimit(error);
					throw error;
				}
				if (options.signal?.aborted || !retryable || !isConnectionError(error))
					throw error;
				return this.#rawModernToolCall(toolName, args, options, scope);
			}
		}
		const call = (client: McpClientLike): Promise<unknown> =>
			client.callTool(
				{ name: toolName, arguments: args },
				{
					resetTimeoutOnProgress: !scope,
					...(options.signal ? { signal: options.signal } : {}),
					timeout: scope
						? Math.max(1, scope.deadlineAt - Date.now())
						: this.#options.timeoutMs,
				},
			);
		const connecting = this.#getClient();
		const client = scope ? await scope.wait(connecting) : await connecting;
		const generation = this.#generation;
		try {
			const calling = call(client);
			const result = scope ? await scope.wait(calling) : await calling;
			if (scope)
				scope.charge(
					new TextEncoder().encode(JSON.stringify(result)).byteLength,
				);
			return result;
		} catch (error) {
			if (isRateLimitError(error)) {
				this.recordRateLimit(error);
				throw error;
			}
			// Only self-heal a dropped shared connection, and only for idempotent
			// reads. A non-connection error (JSON-RPC -32603, validation, auth)
			// propagates without touching the shared client.
			if (options.signal?.aborted || !retryable || !isConnectionError(error))
				throw error;
			// Reset once — but skip if a sibling concurrent read already
			// reconnected (its bump changed #generation), so concurrent reads
			// never close each other's freshly-reconnected client.
			if (this.#generation === generation) await this.#resetClient();
			return await call(await this.#getClient());
		}
	}

	getTimeoutMs(): number {
		return this.#options.timeoutMs;
	}

	refreshSession(): Promise<SessionRefreshOutcome> | undefined {
		return this.#oauthProvider?.refreshSession?.();
	}

	/**
	 * Open an `events/stream` push stream on the selected gateway. Returns null
	 * when the gateway does not offer stream delivery (the JSON-RPC
	 * method-not-found answer), so callers keep polling. The returned iterable
	 * yields parsed `notifications/events` frames until the server closes the
	 * response or the signal aborts it.
	 */
	async openEventStream(
		subscriptions: ChannelSubscription[],
		options: { signal?: AbortSignal } = {},
	): Promise<AsyncIterable<EventStreamFrame> | null> {
		await this.ensureModernProtocol(options.signal);
		const trace = createCliRequestTrace(this.#options.headers, undefined);
		const headers = new Headers({
			...trace.headers,
			[MCP_METHOD_HEADER]: "events/stream",
			[MCP_PROTOCOL_VERSION_HEADER]: MCP_MODERN_PROTOCOL_VERSION,
			"Accept-Encoding": "identity",
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		});
		options.signal?.throwIfAborted();
		const token = await this.#requestAccessToken();
		options.signal?.throwIfAborted();
		if (token) headers.set("Authorization", `Bearer ${token}`);
		const response = await this.#fetch(this.#options.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: crypto.randomUUID(),
				method: "events/stream",
				params: {
					subscriptions,
					_meta: {
						...trace.meta,
						[MCP_PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
						[MCP_CLIENT_INFO_META_KEY]: CLI_CLIENT_INFO,
						[MCP_CLIENT_CAPABILITIES_META_KEY]: CLI_CLIENT_CAPABILITIES,
					},
				},
			}),
			signal: options.signal,
		});
		if (
			(response.headers.get("Content-Type") ?? "").includes(
				"text/event-stream",
			) &&
			response.body
		)
			return readEventStreamFrames(response.body);
		const text = await response.text().catch(() => "");
		let payload: unknown;
		try {
			payload = JSON.parse(text);
		} catch {
			payload = undefined;
		}
		const rpcError =
			isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
		if (response.status === 404 || rpcError?.code === -32601) return null;
		if (rpcError) {
			throw new Error(`MCP events/stream error: ${JSON.stringify(rpcError)}`);
		}
		if (!response.ok)
			throw new Error(
				`MCP events/stream failed (${response.status}): ${text.slice(0, 500)}`,
			);
		return null;
	}
}

/**
 * Read `notifications/events` frames off an open `events/stream` SSE body.
 * Keepalive comments, the subscription acknowledgement and the closing result
 * frame are not events and are skipped.
 */
async function* readEventStreamFrames(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<EventStreamFrame> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let end = buffer.indexOf("\n\n");
			while (end >= 0) {
				const chunk = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const data = chunk
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (data) {
					try {
						const message = JSON.parse(data) as unknown;
						if (
							isRecord(message) &&
							message.method === "notifications/events" &&
							isRecord(message.params)
						) {
							const frame = eventStreamFrame(message.params);
							if (frame) yield frame;
						}
					} catch {
						// A malformed frame is skipped; the stream position is unaffected.
					}
				}
				end = buffer.indexOf("\n\n");
			}
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
