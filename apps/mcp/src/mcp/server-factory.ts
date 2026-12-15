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
import {
	capServerInstructions,
	codeModeInstructionParts,
	MAX_SERVER_INSTRUCTIONS_CHARS,
} from "./codemode-guidance";
import { readTediEndpointCeiling } from "../tedi-tool-ceiling";
import type {
	AppCapabilities,
	AppMetadata,
} from "@tedix/api-contract/schemas/app";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { mapAppBrandingToProfile } from "@tedix/api-contract/schemas/widget-theme";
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
import {
	type CallerAuthType,
	shouldBypassCodeModeForCaller,
} from "./caller-identity";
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
import type { McpApp, OpenAiWidgetCSP } from "./types";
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
import {
	buildWidgetThemePayload,
	createWidgetCSP,
	fetchWidgetHtml,
} from "./utils/widget";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";

/** Catalog rows need their own configured capability, never a wildcard/namespace fallback. */

const log = createMcpLogger("mcp.server_factory");

// =============================================================================
// CONSTANTS
// =============================================================================

const DEFAULT_APP_CAPABILITIES: AppCapabilities = {
	checkout: { enabled: false },
	cart: { enabled: false },
	wishlist: { enabled: false },
	compare: { enabled: false },
	map: { enabled: false },
	externalCta: { enabled: true },
};

/** Max skills to include in instruction catalog */
const MAX_SKILL_SUMMARIES = 50;

// =============================================================================
// DATA CACHE — Worker-level, shared across requests in same isolate
// =============================================================================

export interface CachedAppData {
	app: McpApp;
	tools: AppTool[];
	catalogMcp?: CatalogMcpMetadata | null;
	catalogResources?: CatalogMcpResource[];
	catalogResourceTemplates?: CatalogMcpResourceTemplate[];
	catalogPrompts?: CatalogMcpPrompt[];
	metadata: AppMetadata | null;
	capabilities: AppCapabilities;
	organizationId: string | undefined;
	expiresAt: number;
	/** Set on one request's copy only: the tedis it mounted by default. */
	defaultCallableTedis?: ServerContext["defaultCallableTedis"];
}

const appContextCache = new Map<
	string,
	{ data: CachedAppData; source?: AppContextPreload }
>();
const appContextInFlight = new Map<string, Promise<CachedAppData>>();
const CACHE_TTL_MS = 60_000;
const MAX_APP_CONTEXT_CACHE_ENTRIES = 500;
const MAX_INSTRUCTIONS_CACHE_ENTRIES = 500;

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

export interface AppContextPreload {
	app: {
		id: string;
		organizationId?: string;
		name: string;
		slug: string;
		domain?: string | null;
		primaryDomain?: string | null;
		description?: string | null;
		logoUrl?: string | null;
		customMcpDomain?: string | null;
		openaiChallengeToken?: string | null;
		openaiAppId?: string | null;
		appStoreStatus?: string | null;
		visibility?: "public" | "private" | "disabled" | null;
		discoveryStatus?: string | null;
		metadata?: AppMetadata | null;
	};
	metadata?: AppMetadata | null;
	tools: AppTool[];
	catalogMcp?: CatalogMcpMetadata | null;
	catalogResources?: CatalogMcpResource[];
	catalogResourceTemplates?: CatalogMcpResourceTemplate[];
	catalogPrompts?: CatalogMcpPrompt[];
}

function buildCachedAppData(
	source: AppContextPreload,
	expiresAt: number,
): CachedAppData {
	const metadata = source.metadata ?? source.app.metadata ?? null;
	const capabilities: AppCapabilities = {
		...DEFAULT_APP_CAPABILITIES,
		...metadata?.capabilities,
	};

	return {
		app: {
			id: source.app.id,
			organizationId: source.app.organizationId,
			name: source.app.name,
			slug: source.app.slug,
			domain: source.app.primaryDomain ?? source.app.domain ?? null,
			description: source.app.description ?? null,
			logoUrl: source.app.logoUrl ?? null,
			customMcpDomain: source.app.customMcpDomain ?? null,
			openaiChallengeToken: source.app.openaiChallengeToken ?? null,
			openaiAppId: source.app.openaiAppId ?? null,
			appStoreStatus: source.app.appStoreStatus ?? null,
			visibility: source.app.visibility ?? undefined,
			discoveryStatus: source.app.discoveryStatus ?? undefined,
		},
		tools: source.tools,
		catalogMcp: source.catalogMcp ?? null,
		catalogResources: source.catalogResources ?? [],
		catalogResourceTemplates: source.catalogResourceTemplates ?? [],
		catalogPrompts: source.catalogPrompts ?? [],
		metadata,
		capabilities,
		organizationId: source.app.organizationId,
		expiresAt,
	};
}

function cacheAppContext(
	entry: CachedAppData,
	source?: AppContextPreload,
): CachedAppData {
	setBoundedCacheEntry(
		appContextCache,
		entry.app.id,
		{ data: entry, source },
		MAX_APP_CONTEXT_CACHE_ENTRIES,
	);
	return entry;
}

// =============================================================================
// INSTRUCTIONS CACHE — Worker-level, keyed by appId
// Avoids a live cognitive.skills.listByApp call on every MCP server build.
// =============================================================================

interface CachedInstructions {
	instructions: string | undefined;
	cachedAt: number;
}

const instructionsCache = new Map<string, CachedInstructions>();

function cacheInstructions(key: string, value: CachedInstructions): void {
	setBoundedCacheEntry(
		instructionsCache,
		key,
		value,
		MAX_INSTRUCTIONS_CACHE_ENTRIES,
	);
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
// CALLER IDENTITY — extracted from request headers (set by edge auth)
// =============================================================================

/**
 * The grant's tool profile, stamped by the edge as JSON after stripping client
 * headers. Absent means unrestricted; a malformed value parses as an empty
 * profile so a bad header can only narrow, never widen.
 */
function readAllowedToolsHeader(raw: string | null): string[] | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		return Array.isArray(value) &&
			value.length <= 200 &&
			value.every(
				(item) =>
					typeof item === "string" && item.length > 0 && item.length <= 256,
			)
			? value
			: [];
	} catch {
		return [];
	}
}

export function extractCallerIdentity(
	request: Request,
): CallerIdentity | undefined {
	const authType = request.headers.get("x-tedix-auth-type");
	if (!authType) return undefined;
	const trustedWorkflowHeaders = authType === "service";
	const parsePositiveIntegerHeader = (name: string): number | undefined => {
		const raw = request.headers.get(name);
		if (!raw || !/^[1-9]\d{0,14}$/.test(raw)) return undefined;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value > 0 ? value : undefined;
	};
	const parseNonNegativeIntegerHeader = (name: string): number | undefined => {
		const raw = request.headers.get(name);
		if (!raw || !/^(?:0|[1-9]\d{0,14})$/.test(raw)) return undefined;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	};
	const tokenHeader = (name: string): string | undefined => {
		const raw = request.headers.get(name);
		return raw && raw.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(raw)
			? raw
			: undefined;
	};
	const decodeHeader = (name: string): string | undefined => {
		const raw = request.headers.get(name);
		if (!raw || raw.length > 2_048) return undefined;
		try {
			const value = decodeURIComponent(raw);
			const hasControlCharacter = [...value].some((character) => {
				const code = character.charCodeAt(0);
				return code <= 31 || code === 127;
			});
			return value.length <= 512 && !hasControlCharacter ? value : undefined;
		} catch {
			return undefined;
		}
	};
	return {
		authType: authType as CallerAuthType,
		clientComponent: tokenHeader("x-tedix-component"),
		cliVersion: tokenHeader("x-tedix-cli-version"),
		userId: request.headers.get("x-tedix-auth-user-id") ?? undefined,
		organizationId: request.headers.get("x-tedix-auth-org-id") ?? undefined,
		email: request.headers.get("x-tedix-auth-email") ?? undefined,
		tediId: request.headers.get("x-tedix-auth-tedi-id") ?? undefined,
		mcpEndpoints: readTediEndpointCeiling(
			request.headers.get("x-tedix-auth-mcp-endpoints"),
		),
		externalAgentPrincipalId:
			request.headers.get("x-tedix-auth-external-principal-id") ?? undefined,
		externalAgentSessionId:
			request.headers.get("x-tedix-auth-external-session-id") ?? undefined,
		externalAgentClientRecordId:
			request.headers.get("x-tedix-auth-external-client-record-id") ??
			undefined,
		externalAgentMcpServerId:
			request.headers.get("x-tedix-auth-external-mcp-server-id") ?? undefined,
		externalAgentHarness:
			request.headers.get("x-tedix-auth-external-harness") ?? undefined,
		externalAgentModel:
			request.headers.get("x-tedix-auth-external-model") ?? undefined,
		clientId: request.headers.get("x-tedix-auth-client-id") ?? undefined,
		humanMcpConsentRevision: tokenHeader("x-tedix-auth-consent-revision"),
		humanMcpConsentResourceId: tokenHeader("x-tedix-auth-consent-resource-id"),
		allowedTools: readAllowedToolsHeader(
			request.headers.get("x-tedix-auth-allowed-tools"),
		),
		requestRunId: tokenHeader("x-tedix-auth-request-run-id"),
		requestRootRunId: tokenHeader("x-tedix-auth-request-root-run-id"),
		requestWorkItemId: tokenHeader("x-tedix-auth-request-work-item-id"),
		credentialMode:
			request.headers.get("x-tedix-auth-credential-mode") ?? undefined,
		scopes: (request.headers.get("x-tedix-auth-scopes") ?? "")
			.split(" ")
			.filter(Boolean),
		// Skill workflow run identity (set by skill-runtime; preserved through
		// the service-binding header rewrite in apps/mcp/src/index.ts).
		skillRunId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-skill-run-id")
			: undefined,
		// Run-starter identity for operator-consent attestation. Set by the skill-runtime bridge from the run row's
		// createdBy; trusted for the same reason skillRunId is — these headers
		// only exist on the service-binding hop.
		skillRunCreatedBy: trustedWorkflowHeaders
			? tokenHeader("x-tedix-run-created-by")
			: undefined,
		skillId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-skill-id")
			: undefined,
		workflowStepId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-step-id")
			: undefined,
		workflowStepName: trustedWorkflowHeaders
			? decodeHeader("x-tedix-workflow-step-name")
			: undefined,
		workflowStepCount: trustedWorkflowHeaders
			? parsePositiveIntegerHeader("x-tedix-workflow-step-count")
			: undefined,
		workflowStepAttempt: trustedWorkflowHeaders
			? parsePositiveIntegerHeader("x-tedix-workflow-step-attempt")
			: undefined,
		workflowExecutionEpoch: trustedWorkflowHeaders
			? parseNonNegativeIntegerHeader("x-tedix-workflow-execution-epoch")
			: undefined,
		workflowCallId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-call-id")
			: undefined,
		workflowIdempotencyKey: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-idempotency-key")
			: undefined,
		forceCodeMode:
			request.headers.get("x-tedix-code-mode")?.toLowerCase() === "force",
		// Tenant control-plane marker (kernel). Only the post-auth
		// service-binding rewrite in index.ts can set this header (the
		// x-tedix-auth-* namespace is stripped from all incoming MCP requests).
		kernel: request.headers.get("x-tedix-auth-kernel") === "true" || undefined,
		approvedFactoryRequestId:
			request.headers.get("x-tedix-auth-approved-factory-request") ?? undefined,
		approvedWorkResponderUserId:
			request.headers.get("x-tedix-auth-approved-work-responder") ?? undefined,
		approvedHomeUserId:
			request.headers.get("x-tedix-auth-approved-home-user") ?? undefined,
	};
}

// =============================================================================
// CSP BUILDING
// =============================================================================

function toWss(url: string): string {
	return url.replace(/^https:/, "wss:");
}

function buildCoreCspDomains(env: {
	MCP_UI_URL: string;
	MCP_URL: string;
	API_URL: string;
	ENVIRONMENT?: string;
	PLATFORM_DOMAIN?: string;
}): { connectDomains: string[]; resourceDomains: string[] } {
	const isProd = env.ENVIRONMENT === "production";
	const domain = platformDomain(env);
	const allowDomain = (url: string) => !isProd || url.includes(domain);

	const widgetUrl = allowDomain(env.MCP_UI_URL) ? env.MCP_UI_URL : "";
	const mcpUrl = allowDomain(env.MCP_URL) ? env.MCP_URL : "";
	const apiUrl = allowDomain(env.API_URL) ? env.API_URL : "";

	if (isProd && (!widgetUrl || !mcpUrl || !apiUrl)) {
		console.warn(
			"[MCP] Core CSP domains filtered in production. Check MCP_UI_URL/MCP_URL/API_URL envs.",
		);
	}

	return {
		connectDomains: [
			widgetUrl,
			widgetUrl ? toWss(widgetUrl) : "",
			mcpUrl,
			mcpUrl ? toWss(mcpUrl) : "",
			apiUrl,
		].filter((domain): domain is string => Boolean(domain)),
		resourceDomains: [widgetUrl].filter((domain): domain is string =>
			Boolean(domain),
		),
	};
}

async function buildCspForApp(
	cachedData: CachedAppData,
	tool: AppTool | undefined,
	env: CloudflareEnv,
): Promise<OpenAiWidgetCSP> {
	const coreCsp = buildCoreCspDomains(env);

	if (!cachedData.app.id) {
		return createWidgetCSP({
			connect_domains: coreCsp.connectDomains,
			resource_domains: coreCsp.resourceDomains,
		});
	}

	const connectDomains: string[] = [...coreCsp.connectDomains];
	const resourceDomains: string[] = [...coreCsp.resourceDomains];
	const frameDomains: string[] = [];
	const redirectDomains: string[] = [];

	const applyDomains = (
		domains: { domainType: string; domainUrl: string }[],
	) => {
		for (const domain of domains) {
			switch (domain.domainType) {
				case "connect":
					connectDomains.push(domain.domainUrl);
					break;
				case "frame":
					frameDomains.push(domain.domainUrl);
					break;
				case "redirect":
					redirectDomains.push(domain.domainUrl);
					break;
				case "resource":
					resourceDomains.push(domain.domainUrl);
					break;
				default:
					resourceDomains.push(domain.domainUrl);
					break;
			}
		}
	};

	// Source 1: mcpConfig.widgetCSP (inline config, always available)
	const widgetCSP = cachedData.metadata?.mcpConfig?.widgetCSP as
		| {
				connect_domains?: string[];
				resource_domains?: string[];
				frame_domains?: string[];
				redirect_domains?: string[];
		  }
		| undefined;
	if (widgetCSP) {
		connectDomains.push(...(widgetCSP.connect_domains ?? []));
		resourceDomains.push(...(widgetCSP.resource_domains ?? []));
		frameDomains.push(...(widgetCSP.frame_domains ?? []));
		redirectDomains.push(...(widgetCSP.redirect_domains ?? []));
	}

	// Source 2: Per-tool CSP domains (from app_tool_csp_domains)
	if (tool?.toolCspDomains?.length) {
		const toolDomains = tool.toolCspDomains
			.filter((d) => d.active !== false)
			.map((domain) => ({
				domainType: domain.domainType,
				domainUrl: domain.domainUrl,
			}));
		applyDomains(toolDomains);
	}

	return createWidgetCSP({
		connect_domains: [...new Set(connectDomains)],
		resource_domains: [...new Set(resourceDomains)],
		...(frameDomains.length > 0 && {
			frame_domains: [...new Set(frameDomains)],
		}),
		...(redirectDomains.length > 0 && {
			redirect_domains: [...new Set(redirectDomains)],
		}),
	});
}

// =============================================================================
// WIDGET HTML
// =============================================================================

export function buildThemePayload(cachedData: CachedAppData) {
	const branding = mapAppBrandingToProfile(cachedData.metadata?.branding);
	return buildWidgetThemePayload(
		{
			id: cachedData.app.id,
			slug: cachedData.app.slug,
			name: cachedData.app.name,
		},
		branding,
		cachedData.metadata?.widgetConfig as Record<string, JsonValue> | undefined,
	);
}

function humanizeSlug(slug: string): string {
	return slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

export async function fetchWidgetHtmlForApp(
	cachedData: CachedAppData,
	route: string,
	_description: string,
	env: CloudflareEnv,
	extraHeaders?: Record<string, string>,
	appSlug = cachedData.app.slug,
): Promise<string> {
	const widgetUrl = env.MCP_UI_URL;
	const fullRoute = `/${appSlug}${route}`;
	const isCurrentApp = appSlug === cachedData.app.slug;
	const theme = isCurrentApp
		? buildThemePayload(cachedData)
		: buildWidgetThemePayload(
				{ id: appSlug, slug: appSlug, name: humanizeSlug(appSlug) },
				mapAppBrandingToProfile(undefined),
			);

	try {
		const html = await fetchWidgetHtml(widgetUrl, fullRoute, {
			theme,
			extraHeaders,
		});
		return html;
	} catch (error) {
		log.error("Failed to fetch widget", {
			event: "server_factory.widget_fetch_failed",
			appId: cachedData.app.id,
			appSlug,
			outcome: "unavailable",
			error,
		});
		return `<!DOCTYPE html>
<html><head><title>Error</title></head>
<body style="font-family: sans-serif; padding: 1rem;">
<h1>Widget Unavailable</h1>
<p>Failed to load widget from ${widgetUrl}${fullRoute}</p>
<p style="color: #666;">${error instanceof Error ? error.message : "Unknown error"}</p>
</body></html>`;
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
		fetchWidgetHtml: (route, description, extraHeaders) =>
			fetchWidgetHtmlForApp(cachedData, route, description, env, extraHeaders),
		fetchWidgetHtmlForAppSlug: (appSlug, route, description, extraHeaders) =>
			fetchWidgetHtmlForApp(
				cachedData,
				route,
				description,
				env,
				extraHeaders,
				appSlug,
			),
	};
	return context;
}

// =============================================================================
// MCP SERVER BUILDER — new per request
// =============================================================================

/**
 * Build server instructions from config + skill catalog.
 * Results are cached per (org, app, tedi) for CACHE_TTL_MS (60s) to avoid a
 * live API call on every MCP initialize handshake. The org must be in the key:
 * skill lookups are org-scoped and shared base apps serve many orgs, so an
 * appId-only key would leak one org's skill names into another org's
 * server instructions.
 */
async function buildServerInstructions(
	cachedData: CachedAppData,
	apiClient: ApiClient,
	callerIdentity: CallerIdentity | undefined,
	connectionAppSlug: string,
): Promise<string | undefined> {
	const appId = cachedData.app.id;
	const orgId = cachedData.organizationId;
	const defaultOrganization =
		callerIdentity?.connectDefaultOrganization?.gatewaySlug;
	const instructionsCacheKey = `${orgId ?? "no-org"}:${appId}:${callerIdentity?.tediId ?? ""}:${connectionAppSlug}:${defaultOrganization ?? ""}`;

	// Cache hit — return early without any API call
	const cached = instructionsCache.get(instructionsCacheKey);
	if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
		return cached.instructions;
	}

	const mcpConfig = cachedData.metadata?.mcpConfig;
	// Platform guidance comes first so the budget cap trims tenant text and the
	// skill list, never the Code Mode line.
	const parts: string[] =
		mcpConfig?.codeMode === true
			? codeModeInstructionParts(connectionAppSlug, defaultOrganization)
			: [];

	if (mcpConfig?.serverInstructions) {
		parts.push(mcpConfig.serverInstructions);
	}

	const autoAppend = mcpConfig?.autoAppendSkillInstructions !== false;
	if (autoAppend && appId) {
		try {
			const summaries = await getCachedSkillSummaries({
				apiClient,
				appId,
				orgId,
				tediId: callerIdentity?.tediId,
				limit: MAX_SKILL_SUMMARIES,
			});

			if (summaries.length > 0) {
				const names = summaries
					.map((s) => s.slug ?? s.title ?? s.id)
					.join(", ");
				const discovery =
					mcpConfig?.codeMode === true
						? "Find skills with `discover.search` in Code Mode and follow each result's load expression."
						: "Use `list_skills` to discover available skills and `read_skill` to load full procedures.";
				parts.push(
					`Skills (${summaries.length}): ${names}. ${discovery} They are also \`skill://{name}/SKILL.md\` resources.`,
				);
			}

			// Aggregated app skill discovery — lightweight hint for cross-app skill awareness.
			// Collects unique _sourceAppId values from tools and checks each for skills.
			// Only emits a one-liner so bootstrap awareness doesn't become a context bomb.
			const sourceAppIds = new Set<string>();
			for (const tool of cachedData.tools) {
				const config = tool.config as Record<string, unknown> | null;
				const sourceAppId = config?._sourceAppId as string | undefined;
				if (sourceAppId && sourceAppId !== appId) {
					sourceAppIds.add(sourceAppId);
				}
			}

			if (sourceAppIds.size > 0) {
				// One batched call, not one per app. A cold apps/api invocation costs
				// seconds of CPU because the `worker-app` graph is evaluated per
				// isolate, so a per-app fan-out meant one cold isolate per app per
				// rebuild; batching collapses that to one.
				const summariesByApp = await getCachedSkillSummariesForApps({
					apiClient,
					appIds: Array.from(sourceAppIds),
					orgId,
					tediId: callerIdentity?.tediId,
					limit: MAX_SKILL_SUMMARIES,
				});
				const appSkillCounts = Array.from(sourceAppIds).map((srcAppId) => {
					const count = (summariesByApp.get(srcAppId) ?? []).length;
					if (count === 0) return null;
					// Find a representative tool name for this source app
					const sampleTool = cachedData.tools.find(
						(t) =>
							(t.config as Record<string, unknown> | null)?._sourceAppId ===
							srcAppId,
					);
					const prefix =
						sampleTool?.toolId?.split("__")[0] ?? srcAppId.slice(0, 8);
					return { prefix, count };
				});

				const withSkills = appSkillCounts.filter(
					(x): x is { prefix: string; count: number } => x !== null,
				);
				if (withSkills.length > 0) {
					const appList = withSkills
						.map((a) => `${a.prefix} (${a.count})`)
						.join(", ");
					parts.push(
						`Aggregated apps with skills: ${appList}. Tool descriptions include \`📋 Skills\` pointers — use \`read_skill({ skillId })\` where available, or \`mcp_read_resource\` for skill:// resources.`,
					);
				}
			}
		} catch (error) {
			console.warn(
				"[MCP] Failed to load skill summaries for instructions:",
				error instanceof Error ? error.message : error,
			);
		}
	}

	const { instructions, truncated } = capServerInstructions(
		parts,
		mcpConfig?.codeMode === true
			? "find skills with `discover.search`"
			: "use `list_skills` for full catalog",
	);
	if (truncated)
		console.warn(
			`[MCP] Server instructions truncated to ${MAX_SERVER_INSTRUCTIONS_CHARS} chars`,
		);

	cacheInstructions(instructionsCacheKey, {
		instructions,
		cachedAt: Date.now(),
	});
	return instructions;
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
	McpServer & { toolResponseTimeoutMs: (name: string) => number | undefined }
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
		toolResponseTimeoutMs: (name: string) =>
			toolResponseTimeoutMs(
				name,
				serverCtx.loadedTools.get(name)?.config,
				cachedData.metadata?.mcpConfig,
			),
	});
}
