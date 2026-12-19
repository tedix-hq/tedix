import type { McpClientManager } from "./client-manager.js";
import type {
	AssignedMcpServer,
	ResolvedMcpCredentials,
	TedixMcpRuntimeOptions,
} from "./runtime.js";
import type { McpConnection } from "./types.js";

const DEFAULT_SYNC_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CONNECT_RETRY_DELAY_MS = 750;
// One extra full-sync retry on the COLD path (no last-known-good connections)
// absorbs a single transient (listServers RPC / AIH resolve / per-server connect)
// that would otherwise strand a delegated tedi's entire tool surface for the turn.
const DEFAULT_COLD_SYNC_RETRY_DELAY_MS = 500;
const DEFAULT_CONNECT_TIMEOUT_MS = 25_000;
const DEFAULT_CREDENTIAL_CACHE_TTL_MS = 50 * 60 * 1000;
const DEFAULT_CREDENTIAL_REFRESH_SKEW_MS = 60 * 1000;

interface CachedCredentials extends ResolvedMcpCredentials {
	cacheExpiresAt: number;
}

export interface RuntimeSyncHost {
	readonly manager: Pick<
		McpClientManager,
		"listConnections" | "connectStatelessSnapshot" | "connect"
	>;
	readonly options: Pick<
		TedixMcpRuntimeOptions,
		"platform" | "preferStatelessConnections"
	>;
	readonly logger: Pick<Console, "warn">;
	readonly syncTtlMs: number;
	readonly connectRetryDelayMs: number;
	readonly coldSyncRetryDelayMs: number;
	readonly connectTimeoutMs: number;
	readonly credentialCacheTtlMs: number;
	readonly credentialRefreshSkewMs: number;
	readonly syncFailureBackoffMs: number;
	readonly credentials: Map<string, CachedCredentials>;
	lastSyncAt: number;
	lastSyncFailureAt: number;
	lastSyncFailureMessage: string | null;
	syncInFlight: Promise<void> | null;
}

export function createRuntimeSyncHost(
	manager: RuntimeSyncHost["manager"],
	options: TedixMcpRuntimeOptions,
	logger: RuntimeSyncHost["logger"],
): RuntimeSyncHost {
	return {
		manager,
		options,
		logger,
		syncTtlMs: options.syncTtlMs ?? DEFAULT_SYNC_TTL_MS,
		connectRetryDelayMs:
			options.connectRetryDelayMs ?? DEFAULT_CONNECT_RETRY_DELAY_MS,
		coldSyncRetryDelayMs:
			options.coldSyncRetryDelayMs ?? DEFAULT_COLD_SYNC_RETRY_DELAY_MS,
		connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
		credentialCacheTtlMs:
			options.credentialCacheTtlMs ?? DEFAULT_CREDENTIAL_CACHE_TTL_MS,
		credentialRefreshSkewMs:
			options.credentialRefreshSkewMs ?? DEFAULT_CREDENTIAL_REFRESH_SKEW_MS,
		syncFailureBackoffMs: 15_000,
		credentials: new Map(),
		lastSyncAt: 0,
		lastSyncFailureAt: 0,
		lastSyncFailureMessage: null,
		syncInFlight: null,
	};
}

export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${label} timed out after ${ms}ms`)),
					ms,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		promise.catch(() => {});
	}
}

export async function ensureSynced(
	host: RuntimeSyncHost,
	options: { force?: boolean } = {},
): Promise<void> {
	// A credential refresh must not race an older candidate into publication.
	while (options.force && host.syncInFlight)
		await host.syncInFlight.catch(() => {});
	// A forced inventory refresh is also a credential refresh. This path is
	// used by security preflights after a managed client's scopes or secret
	// rotate; retaining the prior bearer token would make the refreshed tool
	// snapshot falsely report the old authorization surface until TTL expiry.
	if (options.force) host.credentials.clear();
	const fresh = Date.now() - host.lastSyncAt < host.syncTtlMs;
	if (!options.force && fresh && host.manager.listConnections().length > 0) {
		return;
	}
	if (host.syncInFlight) return host.syncInFlight;
	// Failure backoff: a permanently-broken tedi (no connections, recent
	// total sync failure) would otherwise hammer the upstream every turn.
	// Fail fast instead of piling up latency until the backoff window lapses.
	if (
		!options.force &&
		Date.now() - host.lastSyncFailureAt < host.syncFailureBackoffMs &&
		host.manager.listConnections().length === 0
	) {
		throw new Error(
			host.lastSyncFailureMessage
				? `MCP sync in failure backoff after: ${host.lastSyncFailureMessage}`
				: "MCP sync in failure backoff",
		);
	}
	const sync = syncWithColdRetry(host);
	host.syncInFlight = sync;
	try {
		await sync;
	} finally {
		host.syncInFlight = null;
	}
}

async function syncWithColdRetry(host: RuntimeSyncHost): Promise<void> {
	const progress: { connectStartedAt?: number } = {};
	try {
		await syncAssignedServers(host, progress);
	} catch (err) {
		// Last-known-good fallback: if the manager still holds connections from
		// a prior successful sync, keep serving them rather than stranding the
		// turn tool-less. We deliberately do NOT advance lastSyncAt, so the next
		// ensureSynced call retries the upstream and self-heals.
		if (host.manager.listConnections().length > 0) {
			host.logger.warn(
				"[mcp-client-core] sync failed; serving last-known-good connections:",
				err instanceof Error ? err.message : err,
			);
			return;
		}
		// Cold path (no last-known-good connections): a single transient in the
		// live sync chain (listServers RPC, AIH resolve, or every server's
		// connect) would otherwise strand the ENTIRE tool surface for this turn
		// — and, via the failure backoff, poison the next turn too. This is the
		// flap that drops a delegated tedi's research/memory tools after a cold
		// start (a single per-turn-rebuilt connection carries the whole research
		// surface). Retry the full sync ONCE after a short jittered delay before
		// giving up: recovers the common single-transient case, while a genuinely
		// broken tedi still fails (the retry throws) and the failure backoff then
		// applies to sustained failures only.
		//
		// But only a TRANSIENT is worth retrying. An attempt that consumed the
		// whole connect budget failed on latency, not on a blip: the retry
		// re-runs the same sync against the same cold servers with the same
		// budget ~500 ms later, so it is guaranteed to time out again. Live
		// trace on an idle tedi showed exactly that — "MCP connect
		// tedix-unified timed out after 10000ms" twice, initial then retry —
		// costing ~10 s of dead wall clock before the turn failed anyway, and
		// re-burning a 10 s timeout on each of that tedi's unreachable servers.
		// Elapsed time is the signal rather than the message text, so this
		// survives a reworded timeout error.
		//
		// That reasoning covers per-server connects only. A server-list read
		// that times out usually never left the isolate: production traces show
		// it stuck behind ~10 s of synchronous CPU on the same Durable Object,
		// then aborted the moment the isolate freed, while the next read took
		// under 500 ms. The read is one idempotent internal call, so it keeps
		// the single retry.
		const elapsedMs =
			progress.connectStartedAt === undefined
				? 0
				: Date.now() - progress.connectStartedAt;
		if (elapsedMs >= host.connectTimeoutMs) {
			host.logger.warn(
				`[mcp-client-core] cold sync exhausted the ${host.connectTimeoutMs}ms connect budget in ${elapsedMs}ms; not retrying (latency, not a transient):`,
				err instanceof Error ? err.message : err,
			);
			throw err;
		}
		host.logger.warn(
			"[mcp-client-core] cold sync failed with no last-known-good; retrying once:",
			err instanceof Error ? err.message : err,
		);
		await new Promise((resolve) =>
			setTimeout(
				resolve,
				host.coldSyncRetryDelayMs +
					Math.floor(Math.random() * host.coldSyncRetryDelayMs),
			),
		);
		await syncAssignedServers(host);
	}
}

/**
 * Every `*-unified` gateway aggregates the `tedix` admin app, and Code Mode
 * routes through the unified server whenever one is connected. A direct `tedix`
 * connection there is unused, yet its server/discover and tools/list each
 * re-resolve the full admin catalog and together miss the connect budget.
 * Review fallbacks still connect `tedix` on demand.
 */
export function serversToSync(
	servers: readonly AssignedMcpServer[],
): AssignedMcpServer[] {
	if (
		!servers.some((server) =>
			server.serverId.toLowerCase().endsWith("-unified"),
		)
	)
		return [...servers];
	return servers.filter((server) => server.serverId.toLowerCase() !== "tedix");
}

async function syncAssignedServers(
	host: RuntimeSyncHost,
	progress?: { connectStartedAt?: number },
): Promise<void> {
	const servers = serversToSync(await host.options.platform.listServers());
	if (progress) progress.connectStartedAt = Date.now();
	const results = await Promise.allSettled(
		servers.map(async (server) => {
			const startedAt = performance.now();
			try {
				return await connectServer(host, server);
			} catch (error) {
				host.logger.warn({
					event: "mcp_client.sync_connect_failed",
					serverId: server.serverId,
					elapsedMs: Math.round(performance.now() - startedAt),
					connectTimeoutMs: host.connectTimeoutMs,
					errorName: error instanceof Error ? error.name : "UnknownError",
				});
				throw error;
			}
		}),
	);
	const rejected = results.filter((result) => result.status === "rejected");
	// Total failure: every assigned server rejected. Surface the first reason
	// so callers (ensureSynced) can decide between rethrow and last-known-good.
	const firstRejection = rejected[0];
	if (
		servers.length > 0 &&
		firstRejection &&
		rejected.length === results.length
	) {
		host.lastSyncFailureAt = Date.now();
		host.lastSyncFailureMessage =
			firstRejection.reason instanceof Error
				? firstRejection.reason.message
				: String(firstRejection.reason);
		throw firstRejection.reason;
	}
	// Partial success is success — tools from connected servers beat zero
	// tools. Clear the failure marker and advance the freshness timestamp.
	host.lastSyncFailureAt = 0;
	host.lastSyncFailureMessage = null;
	host.lastSyncAt = Date.now();
}

export async function connectServer(
	host: RuntimeSyncHost,
	server: AssignedMcpServer,
	timeoutMs = host.connectTimeoutMs,
): Promise<McpConnection> {
	const config = {
		url: server.url,
		transport: "streamable-http" as const,
		headers: {},
		headerFactory: () => resolveConnectionHeaders(host, server.url),
		onCredentialInvalidate: (serverUrl: string) => {
			host.credentials.delete(serverUrl);
		},
	};
	const doConnect = async (): Promise<McpConnection> => {
		if (host.options.preferStatelessConnections) {
			try {
				return await host.manager.connectStatelessSnapshot(
					server.serverId,
					config,
				);
			} catch (snapshotErr) {
				host.logger.warn(
					`[mcp-client-core] stateless snapshot failed for ${server.serverId}; retrying once:`,
					snapshotErr instanceof Error ? snapshotErr.message : snapshotErr,
				);
				await new Promise((resolve) =>
					setTimeout(resolve, host.connectRetryDelayMs),
				);
				return await host.manager.connectStatelessSnapshot(
					server.serverId,
					config,
				);
			}
		}
		return host.manager.connect(server.serverId, config, {
			signal: AbortSignal.timeout(timeoutMs),
		});
	};
	return withTimeout(doConnect(), timeoutMs, `MCP connect ${server.serverId}`);
}

async function resolveConnectionHeaders(
	host: RuntimeSyncHost,
	serverUrl: string,
	options: { forceRefresh?: boolean } = {},
): Promise<Record<string, string>> {
	const cached = host.credentials.get(serverUrl);
	if (!options.forceRefresh && cached && cached.cacheExpiresAt > Date.now()) {
		return cached.headers;
	}

	const resolved = await host.options.platform.resolveCredentials(serverUrl);
	const headers = resolved.headers ?? {};
	if (resolved.connectionRequired) {
		throw new Error(
			`Connection required for ${serverUrl}: ${resolved.connectionRequired.providerName}`,
		);
	}
	if (Object.keys(headers).length === 0) {
		throw new Error(
			`resolveCredentials returned empty headers for ${serverUrl}`,
		);
	}

	const expiresAtMs =
		typeof resolved.expiresAt === "number"
			? Math.max(
					Date.now() + 1_000,
					resolved.expiresAt * 1000 - host.credentialRefreshSkewMs,
				)
			: Date.now() + host.credentialCacheTtlMs;
	host.credentials.set(serverUrl, {
		...resolved,
		headers,
		cacheExpiresAt: expiresAtMs,
	});
	return headers;
}
