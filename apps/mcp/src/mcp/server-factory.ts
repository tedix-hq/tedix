/**
 * Stateless MCP Server Factory
 *
 * Builds a new McpServer per request from cached app/tool data.
 * Worker-level Map caches D1 data (60s TTL). Server instances are not
 * cached — the MCP SDK transport owns per-request connection state and guards
 * against reusing a connected server instance.
 *
 * Tool handler closures capture per-request ServerContext (fresh callerIdentity).
 *
 * @module @tedix/mcp/mcp/server-factory
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { AppCapabilities } from "@tedix/api-contract/schemas/app-mcp-config";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { resolvedMcpServerInfo } from "../json-rpc-envelope";
import { toolResponseTimeoutMs } from "../tool-response-timeout";
import type { McpResultCacheHint } from "@tedix/mcp-shared/transport";
import { createMcpLogger } from "../log";
import { type ApiClient, getApiClient } from "../lib/api-client";
import { releaseAggregateSchemaCaches } from "../aggregate-surface-cache";
import { setBoundedCacheEntry } from "../lib/bounded-cache";
import { joinInFlightLoad } from "../lib/step-budget";
import { withUpstreamRetry } from "../upstream";
import { shouldBypassCodeModeForCaller } from "./caller-identity";
import { hasPlatformMcpScope } from "./handler-caller-scope";
import { isPlatformAudienceTool } from "@tedix/mcp-shared/auth/tool-scopes";
import { buildServerInstructions } from "./server-instructions";
import { buildCspForApp, fetchWidgetHtmlForApp } from "./server-widget-csp";
import {
	appContextCache,
	buildCachedAppData,
	CACHE_TTL_MS,
	cacheAppContext,
	type AppContextPreload,
	type CachedAppData,
} from "./app-context-cache";
import { ToolHandler } from "./handler";
import { copyCatalogTool } from "./catalog-projection";
import { withWorkReadDetail } from "./work-read-detail";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import { registerResourceTemplates } from "./registration/resource-templates";
import type {
	AppTool,
	CallerIdentity,
	CatalogMcpMetadata,
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	CatalogMcpPrompt,
	ServerContext,
} from "./server-context";
import {
	getCachedSkillSummaries,
	getCachedSkillSummariesForApps,
	mapWithConcurrency,
} from "./skill-cache";
import { enrichToolsWithSkills } from "./skill-tool-enrichment";
import { registerAppPrompts } from "./prompt-registration";
import { registerAppSkills } from "./skill-registration";
import {
	registerBootstrapResources,
	registerBootstrapTools,
} from "./registration/bootstrap";
import { registerGenUiAuthoringTools } from "./genui-tool-registration";
import type { McpApp } from "./types";
import { registerAccountProfile } from "./registration/account-profile";
import {
	isCodeModeNativeOptIn,
	SESSION_NATIVE_HOME_TOOL_IDS,
} from "./code-mode-native-tools";
import {
	registerGetInfoTool,
	isConfiguredCatalogTool,
} from "./registration/bootstrap";
import { buildCallerTelemetryFields, trackMcpEvent } from "./utils/analytics";

/** Catalog rows need their own configured capability, never a wildcard/namespace fallback. */

const log = createMcpLogger("mcp.server_factory");

const appContextInFlight = new Map<string, Promise<CachedAppData>>();

/**
 * SEP-2549 CacheableResult freshness hints for the list surfaces this edge
 * serves (`tools/list`, `prompts/list`, `resources/list`,
 * `resources/templates/list`).
 *
 * `listTtlMs` mirrors the cache actually backing the mount: plain per-app
 * servers rebuild from the 60s D1 app-data cache in this file
 * (`CACHE_TTL_MS`, the default); aggregate surfaces pass their own
 * `AGGREGATE_SURFACE_CACHE_TTL_MS` (120s L1 surface cache in index.ts) so
 * clients key freshness off the protocol hint instead of timers.
 *
 * `cacheScope` is `"private"`: every list is org/app-scoped D1 data, and
 * `tools/list` is additionally caller-filtered (`isMcpToolVisibleToCaller`),
 * so a shared cache must never serve these results across users.
 * Prompt/resource catalogs are fixed in each stateless server snapshot; the
 * edge refreshes them from D1 on the cache TTL and does not advertise
 * listChanged notifications it cannot deliver to an already-ended request.
 *
 * `resources/read` keeps the transport's per-method default; per-result
 * overrides (skill index, static ui:// templates) ride the
 * `MCP_RESULT_CACHE_HINT_META_KEY` marker instead.
 */
export function buildEdgeListCacheHints(
	listTtlMs: number = CACHE_TTL_MS,
): Record<string, McpResultCacheHint> {
	const hint: McpResultCacheHint = { ttlMs: listTtlMs, cacheScope: "private" };
	return {
		"tools/list": hint,
		"prompts/list": hint,
		"resources/list": hint,
		"resources/templates/list": hint,
		// SEP-2640: skills/list carries the base protocol's list-caching
		// attributes on 2026-07-28, same semantics as the other list surfaces.
		"skills/list": hint,
	};
}

// =============================================================================
// TOOL HANDLER SINGLETON — ToolHandler is stateless; reuse across requests
// =============================================================================

const sharedToolHandler = new ToolHandler();

/**
 * Get app context from cache or fetch from API.
 * Cache miss: 1 D1 query via API_SERVICE binding (~5ms).
 */
export async function getAppContext(
	appId: string,
	appSlug: string,
	env: CloudflareEnv,
	preload?: AppContextPreload,
): Promise<CachedAppData> {
	const cached = appContextCache.get(appId);
	const source = preload?.app.id === appId ? preload : undefined;
	// Routing supplies the current app snapshot. A cached projection for the
	// same app ID may have been built from an earlier version of its tools.
	if (
		cached &&
		cached.data.expiresAt > Date.now() &&
		(!source || cached.source === source)
	) {
		return cached.data;
	}
	if (source) {
		return cacheAppContext(
			buildCachedAppData(source, Date.now() + CACHE_TTL_MS),
			source,
		);
	}

	const client = getApiClient({
		serviceFetch: env.API_SERVICE,
	});

	// Bounded retry inside the shared in-flight resolver (same rationale as
	// resolveAppFromHostname): absorbs a warming/transiently-dropped apps/api.
	// `App not found` is a plain Error (not 5xx / network-lost) so it is never
	// retried.
	const resolver = withUpstreamRetry(
		async () => {
			const result = await client.apps.getBySlugWithTools({ slug: appSlug });

			if (!result?.app) {
				throw new Error(`App not found: ${appSlug}`);
			}

			return buildCachedAppData(
				{
					app: result.app,
					metadata: result.app.metadata as AppMetadata | null,
					tools: result.tools,
					catalogMcp: result.catalogMcp ?? null,
					catalogResources: result.catalogResources ?? [],
					catalogResourceTemplates: result.catalogResourceTemplates ?? [],
					catalogPrompts: result.catalogPrompts ?? [],
				},
				Date.now() + CACHE_TTL_MS,
			);
		},
		{ operation: "load_app_context", resource: appSlug },
	).then(cacheAppContext);

	appContextInFlight.set(appId, resolver);
	try {
		return await joinInFlightLoad(appContextInFlight, appId, resolver, {
			step: "app_context_join",
			budgetMs: 30_000,
			resource: appSlug,
		});
	} finally {
		if (appContextInFlight.get(appId) === resolver)
			appContextInFlight.delete(appId);
	}
}

// =============================================================================
// SERVER CONTEXT BUILDER — per-request, fresh identity
// =============================================================================

/**
 * Build a per-request ServerContext. Tool handler closures close over this.
 * CRITICAL: This must be called per-request, not cached.
 */
export function buildServerContext(
	server: McpServer,
	cachedData: CachedAppData,
	callerIdentity: CallerIdentity | undefined,
	env: CloudflareEnv,
	execCtx: ExecutionContext,
	connectionLabel?: string,
	traceId?: string,
	tracestate?: string,
	bearerToken?: string,
	requestMeta?: Record<string, unknown>,
	requestedCodeModeNamespaces?: ReadonlySet<string> | null,
	connectionAppSlug?: string,
	loadDiscoveryTool?: ServerContext["loadDiscoveryTool"],
	codeModeCatalogComplete = false,
	personalAgentSession?: ServerContext["personalAgentSession"],
): ServerContext {
	const apiClient = getApiClient({
		serviceFetch: env.API_SERVICE,
		orgId: cachedData.organizationId,
	});

	const toolHandler = sharedToolHandler;

	const context: ServerContext = {
		loadDiscoveryTool: loadDiscoveryTool
			? async (tool) => withWorkReadDetail(await loadDiscoveryTool(tool))
			: undefined,
		codeModeCatalogComplete,
		catalogTransport: async (config, input) => {
			const { executeCatalogOperation } = await import("./codemode-catalog");
			return executeCatalogOperation(context, config, input);
		},
		server,
		env,
		ctx: execCtx,
		appId: cachedData.app.id,
		appSlug: cachedData.app.slug,
		connectionAppSlug: connectionAppSlug ?? cachedData.app.slug,
		app: cachedData.app,
		appMetadata: cachedData.metadata,
		appCapabilities: cachedData.capabilities,
		apiClient,
		apiOrganizationId: cachedData.organizationId,
		toolHandler,
		callerIdentity,
		personalAgentSession,
		defaultCallableTedis: cachedData.defaultCallableTedis,
		traceId: traceId || crypto.randomUUID(),
		tracestate,
		requestMeta,
		requestedCodeModeNamespaces: requestedCodeModeNamespaces ?? null,
		connectionLabel,
		bearerToken,
		registeredTools: new Map(),
		registeredResources: new Map(),
		registeredPrompts: new Map(),
		loadedTools: new Map(),
		catalogResources: [...(cachedData.catalogResources ?? [])],
		catalogResourceTemplates: [...(cachedData.catalogResourceTemplates ?? [])],
		catalogPrompts: [...(cachedData.catalogPrompts ?? [])],
		appToolIds: new Set(),
		appResourceIds: new Set(),
		toolOutputTemplates: new Map(),
		toolSkillMap: new Map(),
		getServerVersion: () =>
			cachedData.metadata?.mcpConfig?.serverVersion ?? "1.0.0",
		getWidgetDomain: () =>
			cachedData.metadata?.mcpConfig?.widgetDomain ?? env.MCP_UI_URL,
		buildAppCsp: (tool) => buildCspForApp(cachedData, tool, env),
		fetchWidgetHtml: (route, description, options) =>
			fetchWidgetHtmlForApp(cachedData, route, description, env, options),
		fetchWidgetHtmlForAppSlug: (appSlug, route, description, options) =>
			fetchWidgetHtmlForApp(
				cachedData,
				route,
				description,
				env,
				options,
				appSlug,
			),
	};
	return context;
}

/**
 * Build a fully configured McpServer from cached data.
 * Registers all tools, resources, and skills.
 * Returns the server ready for mountMcp() (@tedix/mcp-shared/transport).
 */
export async function buildMcpServer(
	cachedData: CachedAppData,
	callerIdentity: CallerIdentity | undefined,
	env: CloudflareEnv,
	execCtx: ExecutionContext,
	connectionLabel?: string,
	traceId?: string,
	tracestate?: string,
	bearerToken?: string,
	requestedToolName?: string,
	requestMeta?: Record<string, unknown>,
	requestedCodeModeNamespaces?: ReadonlySet<string> | null,
	connectionAppSlug?: string,
	clientAppsSupported = false,
	loadDiscoveryTool?: ServerContext["loadDiscoveryTool"],
	codeModeCatalogComplete = false,
	personalAgentSession?: ServerContext["personalAgentSession"],
): Promise<
	McpServer & {
		toolResponseTimeoutMs: (
			name: string,
			args?: Record<string, unknown>,
		) => number | undefined;
	}
> {
	const startTime = Date.now();
	// Full schemas from earlier gateway calls can exhaust the isolate while
	// importing Code Mode beside this request's compact catalog.
	if (loadDiscoveryTool) releaseAggregateSchemaCaches();

	// Create org-scoped API client for skill fetching
	const orgApiClient = getApiClient({
		serviceFetch: env.API_SERVICE,
		orgId: cachedData.organizationId,
	});

	const serverName =
		cachedData.metadata?.mcpConfig?.serverName ?? `${cachedData.app.name} MCP`;
	const serverVersion =
		cachedData.metadata?.mcpConfig?.serverVersion ?? "1.0.0";

	const skipCodeMode = shouldBypassCodeModeForCaller(
		callerIdentity,
		requestedToolName,
		cachedData.tools,
	);
	// A named execution cannot read initialize instructions or skill resources.
	// Keep its fresh server/context, but leave discovery-only I/O to discovery.
	const executionOnly = requestedToolName === "code" || skipCodeMode;
	const instructions = executionOnly
		? undefined
		: await buildServerInstructions(
				cachedData,
				orgApiClient,
				callerIdentity,
				connectionAppSlug ?? cachedData.app.slug,
			);

	const server = createMcpServer(resolvedMcpServerInfo(cachedData), {
		...(instructions ? { instructions } : {}),
		capabilities: {
			extensions: {
				"io.modelcontextprotocol/apps": {},
				"io.modelcontextprotocol/ui": {},
				// Same declared shape as the modern server/discover path in
				// src/index.ts — the transport serves resources/directory/read on
				// both handshakes, so legacy clients must be told they may call it.
				"io.modelcontextprotocol/skills": { directoryRead: true },
			},
		},
	});

	// Build per-request context — closures capture this, not cached data
	const serverCtx = buildServerContext(
		server,
		cachedData,
		callerIdentity,
		env,
		execCtx,
		connectionLabel,
		traceId,
		tracestate,
		bearerToken,
		requestMeta,
		requestedCodeModeNamespaces,
		connectionAppSlug,
		loadDiscoveryTool,
		codeModeCatalogComplete,
		personalAgentSession,
	);

	// Pre-populate loadedTools from cached data.
	// When a chatgptToolAllowlist is configured and the caller is unauthenticated
	// (i.e. ChatGPT connecting without OAuth yet), only expose the allowlisted tools.
	// Authenticated callers (tedis, service bindings, OAuth users) always see all tools.
	const chatgptAllowlist = cachedData.metadata?.mcpConfig
		?.chatgptToolAllowlist as string[] | undefined;
	const isUnauthenticated = !callerIdentity;
	const shouldFilter =
		chatgptAllowlist && chatgptAllowlist.length > 0 && isUnauthenticated;
	const allowSet = shouldFilter ? new Set(chatgptAllowlist) : null;

	// A grant-scoped tool profile is stronger than the ChatGPT allowlist: it is
	// the human's verified consent choice, so it narrows the whole loaded
	// surface (list, search, describe and invoke) for the authenticated caller.
	// Code Mode outer tools and the native catalog pair are code-built and
	// never come from cachedData.tools, so they are unaffected.
	const grantAllowSet =
		callerIdentity?.allowedTools != null
			? new Set(callerIdentity.allowedTools)
			: null;

	// Staff tools are mounted only for platform principals and service calls.
	const platformPrincipal =
		callerIdentity?.authType === "service" ||
		hasPlatformMcpScope(callerIdentity);

	const codeModeRequested = cachedData.metadata?.mcpConfig?.codeMode === true;
	// Programmatic direct tool calls should not materialize giant aggregate
	// surfaces. They already identify the exact D1 tool they want; Code Mode
	// outer tools and session discovery stay on the compact Code Mode surface.
	const directCatalog =
		skipCodeMode &&
		cachedData.tools.some(
			(tool) =>
				tool.toolId === requestedToolName && isConfiguredCatalogTool(tool),
		);
	const directToolAllowSet =
		skipCodeMode && requestedToolName && !directCatalog
			? new Set([requestedToolName])
			: null;

	// Count owners before applying caller filters. An opted-in name must identify
	// one hydrated row even when the other owner would not be exposed.
	const seenToolIds = new Set<string>();
	const duplicateToolIds = new Set<string>();
	for (const { toolId } of cachedData.tools) {
		if (seenToolIds.has(toolId)) duplicateToolIds.add(toolId);
		else seenToolIds.add(toolId);
	}
	for (const tool of cachedData.tools) {
		const duplicate = duplicateToolIds.has(tool.toolId);
		if (tool.config?.nativeDirect === true && duplicate) continue;
		if (
			tool.config?.transport === "catalog" &&
			(!isConfiguredCatalogTool(tool) || duplicate)
		)
			continue;
		if (allowSet && !allowSet.has(tool.toolId)) continue;
		if (grantAllowSet && !grantAllowSet.has(tool.toolId)) continue;
		if (!platformPrincipal && isPlatformAudienceTool(tool)) continue;
		serverCtx.loadedTools.set(tool.toolId, copyCatalogTool(tool));
	}

	if (allowSet) {
		console.log(
			`[MCP] Filtered to ${serverCtx.loadedTools.size}/${cachedData.tools.length} tools (chatgptToolAllowlist)`,
		);
	}
	if (grantAllowSet) {
		console.log(
			`[MCP] Filtered to ${serverCtx.loadedTools.size}/${cachedData.tools.length} tools (grant allowedTools)`,
		);
	}

	// A named shard-backed Code Mode call needs skill descriptions only if its
	// program opens discovery. Keep that lookup off the normal execution path.
	const shardCodeCall =
		requestedToolName === "code" && codeModeRequested && !!loadDiscoveryTool;
	if ((!skipCodeMode || directCatalog) && !shardCodeCall)
		await enrichToolsWithSkills(serverCtx);

	// Register tools — Code Mode or standard
	// Programmatic callers get compact Code Mode for discovery and outer Code
	// Mode calls, then typed direct-tool registration only for a named tools/call.
	let codeModeActive = false;

	if (codeModeRequested && !skipCodeMode) {
		// Compact handshakes and direct native calls do not need this execution graph.
		const { registerCodeModeTools } = await import("./codemode");
		codeModeActive = await registerCodeModeTools(
			server,
			serverCtx,
			shardCodeCall ? () => enrichToolsWithSkills(serverCtx) : undefined,
		);
		if (!codeModeActive && shardCodeCall)
			await enrichToolsWithSkills(serverCtx);
	}

	// This shard-backed request contains only the named Code Mode call. It
	// cannot invoke a native tool or read a widget from this server.
	if (codeModeActive && !shardCodeCall) {
		const { registerDynamicTool } = await import("./widget-tool-registration");
		registerAccountProfile(serverCtx);
		registerGetInfoTool(serverCtx, cachedData.tools);
		// Code Mode is the compact agent surface: `code` for discovery/execution and
		// `ask` for durable Home delegation. Resources and prompts remain protocol
		// capabilities; implementation helpers do not become top-level tools.
		if (!executionOnly) {
			registerBootstrapResources(serverCtx);
			registerResourceTemplates(serverCtx);
			await registerAppSkills(serverCtx);
			await registerAppPrompts(serverCtx);
		}
		const registeredResourceUris = new Set<string>();
		for (const tool of serverCtx.loadedTools.values()) {
			if (
				!isConfiguredCatalogTool(tool) &&
				!(
					clientAppsSupported &&
					tool.enabled &&
					tool.config?.nativeDirect === true &&
					resolveToolWidgetRoute(tool) &&
					isCodeModeNativeOptIn(cachedData.metadata?.mcpConfig, tool.toolId)
				) &&
				((tool.meta as Record<string, unknown> | null | undefined)?.source !==
					"homeSurface" ||
					!SESSION_NATIVE_HOME_TOOL_IDS.includes(
						tool.toolId as (typeof SESSION_NATIVE_HOME_TOOL_IDS)[number],
					))
			)
				continue;
			try {
				await registerDynamicTool(serverCtx, tool, registeredResourceUris);
			} catch (error) {
				log.error("Failed to register home tool", {
					event: "server_factory.home_tool_registration_failed",
					appId: serverCtx.appId,
					toolName: tool.toolId,
					outcome: "unavailable",
					error,
				});
			}
		}
	} else if (!codeModeActive) {
		const { registerDynamicTool } = await import("./widget-tool-registration");
		// Standard mode: register all tools individually
		// Internal service callers skip bootstrap tools/resources entirely:
		//   • get_info / __track_widget_analytics are chat-client helpers.
		//   • bootstrap list_skills/read_skill collide with D1 cognitive
		//     app_tools rows of the same name on the tedix admin app.
		// The service caller already knows exactly which D1 tool it wants.
		if (!skipCodeMode) {
			registerBootstrapTools(serverCtx, cachedData.tools);
			registerBootstrapResources(serverCtx);
		}
		registerResourceTemplates(serverCtx);
		if (directCatalog) {
			const selected = serverCtx.loadedTools.get(requestedToolName!);
			if (selected) await registerDynamicTool(serverCtx, selected);
		} else if (directToolAllowSet) {
			const selected = serverCtx.loadedTools.get(requestedToolName!);
			if (selected) {
				const full =
					selected.config?._discoveryShard === true
						? await serverCtx.loadDiscoveryTool?.(selected)
						: selected;
				if (!full) throw new Error("Discovery schema loader is unavailable");
				serverCtx.loadedTools.set(full.toolId, full);
				await registerDynamicTool(serverCtx, full);
			}
		} else {
			const { registerAppTools } = await import("./app-tool-registration");
			await registerAppTools(serverCtx);
		}
		// Skill-discovery tools (`list_skills` / `read_skill` registered by
		// registerAppSkills) collide with the cognitive D1 `list_skills`
		// app_tools row on the tedix admin app. For service callers we
		// already have those D1 rows registered above and don't need the
		// chat-client discovery tools, so skip.
		if (!executionOnly) {
			await registerAppSkills(serverCtx);
			await registerAppPrompts(serverCtx);
		}
	}

	console.log(
		`[MCP] Built server "${serverName}" v${serverVersion} with ${serverCtx.registeredTools.size + Number(codeModeActive)} tools in ${Date.now() - startTime}ms`,
	);

	trackMcpEvent(env, {
		timestamp: new Date().toISOString(),
		eventType: "session_init",
		appId: cachedData.app.id,
		appSlug: cachedData.app.slug,
		organizationId: cachedData.organizationId,
		...buildCallerTelemetryFields(callerIdentity, personalAgentSession),
		traceId: serverCtx.traceId,
		success: true,
		durationMs: Date.now() - startTime,
	});

	return Object.assign(server, {
		toolResponseTimeoutMs: (name: string, args?: Record<string, unknown>) =>
			toolResponseTimeoutMs(
				name,
				serverCtx.loadedTools.get(name)?.config,
				cachedData.metadata?.mcpConfig,
				args,
			),
	});
}
