import {
	Client,
	type ClientCapabilities,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	createSdkAuthProvider,
	executeWithAuthRecovery,
	extractBearerToken,
	resolveRequestHeaders,
	withoutAuthorizationHeader,
} from "./client-auth";
import { MODERN_CLIENT_INFO } from "./client-capabilities";
import type { McpClientManager } from "./client-manager";
import { mergeSkillIndex } from "./client-resources";
import type {
	BoundedPriorDiscovery,
	ManagedConnection,
	StatelessManagedConnection,
} from "./connections";
import {
	normalizeDeclaredExtensions,
	priorDiscoveryFromConnection,
	requestHeadersIdentity,
	SDK_PRIOR_DISCOVERY_TTL_MS,
} from "./discovery-cache";
import { createAgentElicitationResolver } from "./elicitation-resolver";
import { buildGuidanceResourceSummaries } from "./guidance";
import {
	mapPromptsListResult,
	mapResourcesListResult,
	mapResourceTemplatesListResult,
	mapToolsListResult,
} from "./list-mappers";
import { guardedMcpFetch } from "./managed-fetch";
import type {
	McpConnection,
	McpPromptInfo,
	McpResourceInfo,
	McpResourceTemplateInfo,
	McpServerConfig,
} from "./types";

const MCP_CLIENT_JSON_SCHEMA_VALIDATOR = new CfWorkerJsonSchemaValidator({
	draft: "2020-12",
});

function createMcpClient(
	capabilities: ClientCapabilities = {},
	onListChanged?: () => void,
): Client {
	return new Client(MODERN_CLIENT_INFO, {
		capabilities,
		jsonSchemaValidator: MCP_CLIENT_JSON_SCHEMA_VALIDATOR,
		...(onListChanged
			? {
					// SDK v2 maps these handlers to unsolicited legacy notifications or
					// auto-opens one 2026 subscriptions/listen stream as appropriate.
					listChanged: {
						tools: { onChanged: () => onListChanged() },
						resources: { onChanged: () => onListChanged() },
						prompts: { onChanged: () => onListChanged() },
					},
				}
			: {}),
		// Current-only: pin the finalized revision so the SDK never probes and
		// falls back to an initialize/session handshake.
		versionNegotiation: { mode: { pin: MCP_MODERN_PROTOCOL_VERSION } },
	});
}

async function createSdkTransport(
	manager: McpClientManager,
	config: McpServerConfig,
): Promise<{
	transport: StreamableHTTPClientTransport;
	authContextKey: string;
}> {
	const headers = await resolveRequestHeaders(config);
	const bearerToken = extractBearerToken(headers);
	const hasBearerToken = Boolean(bearerToken);
	const staticHeaders = hasBearerToken
		? withoutAuthorizationHeader(headers)
		: headers;
	const transport = new StreamableHTTPClientTransport(new URL(config.url), {
		...(hasBearerToken
			? {
					authProvider: createSdkAuthProvider(config, bearerToken as string),
				}
			: {}),
		requestInit: { headers: staticHeaders },
		fetch: (url, init) => {
			const headers = new Headers(init?.headers);
			for (const [key, value] of Object.entries(
				manager.outboundTraceContext().headers,
			))
				headers.set(key, value);
			return guardedMcpFetch(String(url), { ...init, headers });
		},
		onInsufficientScope: "throw",
	});
	return {
		transport,
		authContextKey: await requestHeadersIdentity(headers),
	};
}

export async function openConnection(
	manager: McpClientManager,
	serverId: string,
	config: McpServerConfig,
	priorDiscovery?: BoundedPriorDiscovery,
	signal?: AbortSignal,
): Promise<ManagedConnection> {
	const transportType = "streamable-http";
	const capabilities: Record<string, unknown> = {
		// Tasks extension: SDK-path tool results are still polled to terminal
		// state via resolveTaskResult, so this path drives the same
		// tasks/get|update round-trip as the stateless path and must say so —
		// previously only the raw stateless `_meta` declared it (split-brain).
		extensions: { [MCP_TASKS_EXTENSION]: {} },
	};
	// Declare elicitation support (form mode) so servers can request user input.
	// Sampling (`sampling/createMessage`) is intentionally NOT advertised — it is
	// removed in the finalized MCP revision; tedis use direct model integration.
	capabilities.elicitation = { form: {} };
	const client = createMcpClient(
		capabilities,
		manager.deferOptionalDiscovery
			? undefined
			: () => {
					void manager.refreshConnection(serverId).catch(() => {
						// Non-fatal: the next manual refresh will reconcile state.
					});
				},
	);

	registerElicitationHandler(client);

	const { transport, authContextKey } = await createSdkTransport(
		manager,
		config,
	);
	const reusablePrior =
		priorDiscovery?.authContextKey === authContextKey
			? priorDiscovery
			: undefined;

	// SDK v2 discovery probing precedes request-signal wiring. Closing its
	// transport aborts the probe through the SDK lifecycle as well.
	const abortConnect = () => void transport.close().catch(() => {});
	signal?.addEventListener("abort", abortConnect, { once: true });
	try {
		signal?.throwIfAborted();
		await client.connect(transport, {
			...(reusablePrior ? { prior: reusablePrior.prior } : {}),
			signal,
		});
		signal?.throwIfAborted();
	} catch (error) {
		await client.close().catch(() => {});
		throw error;
	} finally {
		signal?.removeEventListener("abort", abortConnect);
	}
	if (!client.getDiscoverResult()) {
		await client.close().catch(() => {});
		throw new Error(
			`Unsupported MCP server at ${config.url}: server/discover must advertise ${MCP_MODERN_PROTOCOL_VERSION}`,
		);
	}

	const serverVersion = client.getServerVersion();
	const serverCapabilities = client.getServerCapabilities();
	const resourcesCapability = serverCapabilities?.resources;
	const connectionInfo: McpConnection = {
		serverId,
		url: config.url,
		transport: transportType,
		connectedAt: new Date().toISOString(),
		serverName: serverVersion?.name,
		serverVersion: serverVersion?.version,
		capabilities: {
			tools: Boolean(serverCapabilities?.tools),
			resources: Boolean(resourcesCapability),
			resourceTemplates: Boolean(
				resourcesCapability &&
				typeof resourcesCapability === "object" &&
				"templates" in resourcesCapability,
			),
			prompts: Boolean(serverCapabilities?.prompts),
			completions: Boolean(
				(serverCapabilities as { completions?: unknown } | undefined)
					?.completions,
			),
		},
	};

	return {
		mode: "sdk",
		client,
		transport,
		authContextKey,
		priorDiscoveryExpiresAt:
			reusablePrior?.expiresAt ?? Date.now() + SDK_PRIOR_DISCOVERY_TTL_MS,
		config,
		info: connectionInfo,
		tools: [],
		resources: [],
		resourceTemplates: [],
		prompts: [],
		guidance: [],
		extensions: normalizeDeclaredExtensions(serverCapabilities?.extensions),
	};
}

export async function connect(
	manager: McpClientManager,
	serverId: string,
	config: McpServerConfig,
	options?: { signal?: AbortSignal; priorDiscovery?: BoundedPriorDiscovery },
): Promise<McpConnection> {
	if (manager.connections.has(serverId)) {
		await manager.disconnect(serverId);
	}
	if (manager.connections.size >= manager.maxConnections) {
		throw new Error(
			`Maximum connections (${manager.maxConnections}) reached. Disconnect a server first.`,
		);
	}

	const connection = await openConnection(
		manager,
		serverId,
		config,
		options?.priorDiscovery,
		options?.signal,
	);
	try {
		if (manager.deferOptionalDiscovery && connection.mode === "sdk") {
			const result = await connection.client.listTools(undefined, {
				signal: options?.signal,
			});
			options?.signal?.throwIfAborted();
			connection.tools = mapToolsListResult(serverId, result);
			manager.connections.set(serverId, connection);
		} else {
			manager.connections.set(serverId, connection);
			await manager.refreshConnection(serverId, { allowRecovery: false });
		}
		return connection.info;
	} catch (error) {
		if (manager.connections.get(serverId) === connection)
			manager.connections.delete(serverId);
		await closeConnection(connection).catch(() => {});
		throw error;
	}
}

export async function connectStatelessSnapshot(
	manager: McpClientManager,
	serverId: string,
	config: McpServerConfig,
): Promise<McpConnection> {
	if (manager.connections.has(serverId)) {
		await manager.disconnect(serverId);
	}
	if (manager.connections.size >= manager.maxConnections) {
		throw new Error(
			`Maximum connections (${manager.maxConnections}) reached. Disconnect a server first.`,
		);
	}

	const snapshot = await manager.stateless.loadStatelessSnapshot(
		serverId,
		config,
	);
	const connectionInfo: McpConnection = {
		serverId,
		url: config.url,
		transport: "streamable-http",
		connectedAt: new Date().toISOString(),
		capabilities: snapshot.capabilities,
	};
	const conn: StatelessManagedConnection = {
		mode: "stateless",
		config,
		info: connectionInfo,
		tools: snapshot.tools,
		resources: snapshot.resources,
		resourceTemplates: snapshot.resourceTemplates,
		prompts: snapshot.prompts,
		guidance: [],
		extensions: snapshot.extensions,
	};
	conn.skills = await mergeSkillIndex(manager, conn, serverId, conn.resources);
	conn.guidance = buildGuidanceResourceSummaries(
		conn,
		manager.disabledSkills,
		manager.guidanceSummaryMaxChars,
	);
	manager.connections.set(serverId, conn);
	return conn.info;
}

export async function closeConnection(conn: ManagedConnection): Promise<void> {
	if (conn.mode !== "sdk") return;
	const transport = conn.transport as StreamableHTTPClientTransport & {
		terminateSession?: () => Promise<void>;
	};
	await transport.terminateSession?.().catch(() => {});
	await conn.client.close();
}

async function refreshStatelessConnection(
	manager: McpClientManager,
	serverId: string,
	conn: StatelessManagedConnection,
): Promise<McpConnection> {
	const snapshot = await manager.stateless.loadStatelessSnapshot(
		serverId,
		conn.config,
	);
	const next: StatelessManagedConnection = {
		...conn,
		tools: snapshot.tools,
		resources: snapshot.resources,
		resourceTemplates: snapshot.resourceTemplates,
		prompts: snapshot.prompts,
		info: { ...conn.info, capabilities: snapshot.capabilities },
		extensions: snapshot.extensions,
	};
	next.skills = await mergeSkillIndex(manager, next, serverId, next.resources);
	next.guidance = buildGuidanceResourceSummaries(
		next,
		manager.disabledSkills,
		manager.guidanceSummaryMaxChars,
	);
	Object.assign(conn, next);
	return conn.info;
}

export async function disconnect(
	manager: McpClientManager,
	serverId: string,
): Promise<void> {
	const conn = manager.connections.get(serverId);
	if (!conn) throw new Error(`Connection "${serverId}" not found.`);
	try {
		await closeConnection(conn);
	} catch {
		// Already closed.
	}
	manager.connections.delete(serverId);
}

export async function disconnectAll(manager: McpClientManager): Promise<void> {
	await Promise.allSettled(
		[...manager.connections.keys()].map((id) => manager.disconnect(id)),
	);
}

export function listConnections(manager: McpClientManager): McpConnection[] {
	return [...manager.connections.values()].map((connection) => connection.info);
}

export async function reconnect(
	manager: McpClientManager,
	serverId: string,
	signal?: AbortSignal,
): Promise<ManagedConnection> {
	const existing = manager.reconnectInFlight.get(serverId);
	if (existing) return existing;

	const current = manager.connections.get(serverId);
	if (!current) throw new Error(`Connection "${serverId}" not found.`);

	const reconnectPromise = (async () => {
		const config = current.config;
		const priorDiscovery = priorDiscoveryFromConnection(current);
		// Invalidate cached credentials so headerFactory fetches a fresh token
		if (config.onCredentialInvalidate) {
			config.onCredentialInvalidate(config.url);
		}
		try {
			await closeConnection(current);
		} catch {
			// Already closed.
		}
		manager.connections.delete(serverId);
		if (current.mode === "stateless") {
			await manager.connectStatelessSnapshot(serverId, config);
		} else if (manager.deferOptionalDiscovery) {
			await manager.connect(serverId, config, { signal, priorDiscovery });
		} else {
			const reopened = await openConnection(
				manager,
				serverId,
				config,
				priorDiscovery,
			);
			manager.connections.set(serverId, reopened);
			await manager.refreshConnection(serverId, { allowRecovery: false });
		}
		return manager.connections.get(serverId)!;
	})();

	manager.reconnectInFlight.set(serverId, reconnectPromise);
	try {
		return await reconnectPromise;
	} finally {
		manager.reconnectInFlight.delete(serverId);
	}
}

export async function refreshConnection(
	manager: McpClientManager,
	serverId: string,
	options: { allowRecovery?: boolean } = {},
): Promise<McpConnection> {
	return executeWithAuthRecovery(
		manager,
		serverId,
		async (conn) => {
			if (conn.mode === "stateless") {
				return refreshStatelessConnection(manager, serverId, conn);
			}
			const capabilities = conn.client.getServerCapabilities();

			// True atomic-replace: build every "next" snapshot off the side of
			// `conn`, await all listings, then swap them in as a single
			// synchronous block at the end. A reader on a different turn sees
			// either the full previous snapshot or the full new one — never
			// half a refresh (e.g. tools updated but resources still stale, or
			// templates briefly missing while skill-index merge is in flight).
			// ALWAYS attempt to list tools; on a transient error preserve the
			// existing tools rather than downgrading to `[]`. We deliberately do
			// NOT gate on `capabilities?.tools`: `getServerCapabilities()` can
			// momentarily return `undefined` (e.g. right after a mid-conversation
			// reconnect / AIH re-auth, before the fresh `initialize` lands), and
			// the old truthiness gate would then swap in `[]` and STRIP the
			// server's tools — including the Code Mode `code` tool — so
			// `selectCodeServer` throws "No connected MCP server exposes Code
			// Mode" for the rest of the session even though apps/mcp keeps
			// serving Code Mode. A genuinely tool-less server simply returns `[]`.
			const nextToolsPromise = conn.client
				.listTools(undefined, { cacheMode: "refresh" })
				.then((result) => mapToolsListResult(serverId, result))
				.catch(() => conn.tools);

			const nextResourcesPromise = capabilities?.resources
				? conn.client
						.listResources()
						.then((result) => mapResourcesListResult(serverId, result))
				: Promise.resolve<McpResourceInfo[]>([]);

			const nextResourceTemplatesPromise = capabilities?.resources
				? conn.client
						.listResourceTemplates()
						.then((result) => mapResourceTemplatesListResult(serverId, result))
						.catch(() => [])
				: Promise.resolve<McpResourceTemplateInfo[]>([]);

			const nextPromptsPromise = capabilities?.prompts
				? conn.client
						.listPrompts()
						.then((result) => mapPromptsListResult(serverId, result))
				: Promise.resolve<McpPromptInfo[]>([]);

			const [nextTools, nextResources, nextResourceTemplates, nextPrompts] =
				await Promise.all([
					nextToolsPromise,
					nextResourcesPromise,
					nextResourceTemplatesPromise,
					nextPromptsPromise,
				]);

			const nextSkills = capabilities?.resources
				? await mergeSkillIndex(manager, conn, serverId, nextResources)
				: [];

			// Atomic swap. From this point a concurrent reader sees the new
			// snapshot consistently across all four slots.
			conn.tools = nextTools;
			conn.resources = nextResources;
			conn.skills = nextSkills;
			conn.resourceTemplates = nextResourceTemplates;
			conn.prompts = nextPrompts;

			conn.guidance = buildGuidanceResourceSummaries(
				conn,
				manager.disabledSkills,
				manager.guidanceSummaryMaxChars,
			);
			return conn.info;
		},
		options,
	);
}

/** Unsolicited SDK requests have no invocation authority: deterministic form fill only. */
function registerElicitationHandler(client: Client): void {
	client.setRequestHandler("elicitation/create", async (request) => {
		const resolve = createAgentElicitationResolver({});
		const params = request.params;
		if (params.mode === "url") return { action: "decline" as const };
		try {
			const responses = await resolve({
				taskId: "",
				inputRequests: {
					elicitation: {
						message: params.message,
						requestedSchema: params.requestedSchema,
					},
				},
			});
			const response = responses?.elicitation;
			return isRecord(response) && typeof response.action === "string"
				? (response as {
						action: "accept" | "decline" | "cancel";
						content?: Record<string, string | number | boolean | string[]>;
					})
				: { action: "decline" as const };
		} catch {
			return { action: "decline" as const };
		}
	});
}
