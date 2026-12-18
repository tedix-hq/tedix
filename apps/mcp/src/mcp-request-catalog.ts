import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readAggregateActivationEpoch } from "./aggregate-activation-epoch";
import { resolveDefaultCallableTedis } from "./aggregate-default-tedis";
import {
	loadDiscoveryShards,
	refreshDiscoveryShards,
} from "./aggregate-discovery-shards";
import { loadGatewayToolDefinition } from "./aggregate-gateway-index";
import {
	applyHostConnectionDefaultsToAggregateEntries,
	withAggregateHostOrganization,
	withMountToolScopes,
} from "./aggregate-host-defaults";
import { withSelfTediSkills } from "./aggregate-self-tedi";
import { aggregateForegroundReady } from "./aggregate-revalidation";
import { aggregateAndPrefixTools } from "./aggregate-surface";
import {
	aggregateSurfaceRetainedRows,
	releaseAggregateSchemaCaches,
} from "./aggregate-surface-cache";
import type { AggregateAppEntry, InternalAppTool } from "./aggregate-types";
import { isTrustedBrowserBridge } from "./auth-helpers";
import {
	extractDirectToolCallArguments,
	extractDirectlyCalledCodeModeNamespaces,
	extractRequestedCodeModeNamespaces,
} from "./codemode-fast-paths";
import {
	directToolCallNamespaces,
	filterAggregateAppsForCodeNamespaces,
	filterAggregateTedisForCodeNamespaces,
	selectDiscoveryMounts,
} from "./codemode-targeting";
import type { MultiOrgMcpSelection } from "./human-mcp-grant";
import { hydrateAggregateRuntimeKinds } from "./mcp-request-tedis";
import type { McpRequestEnvelope } from "./mcp-request-trace";
import { mcpToolsListResultTransform } from "./mcp-result-transform";
// Keep the generated tedi catalog off the startup path.
import type { AggregateTediEntry } from "./mcp/aggregate-tedis";
import {
	isDirectHomeKernelCall,
	shouldBypassCodeModeForCaller,
	type CallerIdentity,
} from "./mcp/caller-identity";
import { removeProjectedKernelConversationLifecycleTools } from "./mcp/home-surface";
import {
	isNativeCatalogTool,
	withNativeCatalogTools,
} from "./mcp/native-catalog-tools";
import { ensurePlatformOperatorAggregateApps } from "./mcp/platform-operator-aggregation";
import { withRetiredToolAliases } from "./mcp/retired-tool-aliases";
import type { CachedAppData } from "./mcp/app-context-cache";
import { getAppContext } from "./mcp/server-factory";
import { withWorkReadDetail } from "./mcp/work-read-detail";
import type { ResolvedApp } from "./resolution-types";

// A targeted Code Mode request hydrates only the namespace its program names.
// If that one read hits a fast transient, returning the degraded surface makes
// the namespace disappear and the sandbox cannot run. Rebuild once before
// executing the program. Each rebuild retains the existing 12s per-entry cap;
// discovery/full-surface hydration stays single-attempt to avoid multiplying a
// wide fan-out, and persistent failure still reaches the existing diagnostic.
const SELECTIVE_AGGREGATE_HYDRATION_ATTEMPTS = 2;

export async function prepareMcpRequestCatalog({
	request,
	resolvedApp,
	env,
	callerIdentity,
	multiOrgResource,
	multiOrgSelection,
	requestedToolName,
	readBody,
}: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	callerIdentity: CallerIdentity | undefined;
	multiOrgResource: boolean;
	multiOrgSelection: MultiOrgMcpSelection | null | undefined;
	requestedToolName: string | undefined;
	readBody: McpRequestEnvelope["readBody"];
}) {
	// Tool merging builds a per-request copy without mutating the cache.
	let cachedData = await getAppContext(
		resolvedApp.app.id,
		resolvedApp.app.slug,
		env,
		resolvedApp,
	);
	const directAccountBinding =
		cachedData.metadata?.mcpConfig?.connectionInstanceId;
	const directAccountProvider =
		cachedData.metadata?.mcpConfig?.connectionProviderId;
	const configuredAccountScope =
		cachedData.metadata?.mcpConfig?.connectionScope;
	const directAccountScope =
		configuredAccountScope === "user" ||
		configuredAccountScope === "tenant" ||
		configuredAccountScope === "hybrid"
			? configuredAccountScope
			: "tenant";

	if (directAccountBinding) {
		cachedData = {
			...cachedData,
			tools: cachedData.tools.map((tool) => {
				const config = tool.config as Record<string, unknown> | null;
				const auth = config?.auth as Record<string, unknown> | undefined;
				if (
					auth?.type !== "connection" ||
					auth.connectionId !== directAccountProvider
				)
					return tool;
				return {
					...tool,
					config: {
						...config,
						auth: {
							...auth,
							connectionInstanceId: directAccountBinding,
							credentialScope: directAccountScope,
						},
					},
				};
			}),
		};
	}
	if (multiOrgResource && callerIdentity && multiOrgSelection) {
		callerIdentity.verifiedMultiOrgOrganizations =
			multiOrgSelection.organizations;
		// This resource is populated only from the live selected organizations.
		// Ignore any static tools or catalog entries that drift into its D1 row.
		cachedData = {
			...cachedData,
			tools: [],
			catalogResources: [],
			catalogResourceTemplates: [],
			catalogPrompts: [],
		};
	} else {
		// Before direct-call targeting: a catalog call names the namespace to hydrate.
		cachedData = {
			...cachedData,
			tools: withNativeCatalogTools(
				withRetiredToolAliases(cachedData.tools),
				resolvedApp.app.slug,
				cachedData.metadata,
			),
		};
	}
	const requestedCodeModeNamespaces =
		requestedToolName === "code"
			? await extractRequestedCodeModeNamespaces(request)
			: null;
	// Code Mode names its namespaces in the program; a direct call names them in
	// the tool name or its catalog arguments. Only these are hydrated.
	// Cross-org Connect metadata uses verified selection, not a native registry.
	// Explicit organization targets already routed to their gateway above.
	// On Connect, initialize, tools/list and every other non-call method list
	// the same built-in tools whatever the organizations hold, so they hydrate
	// nothing: each client bootstrap otherwise parsed every organization graph
	// on a cold isolate (4-5 s CPU, exceededMemory, 7 Nov 2026).
	// OS reads the built-in widget shell from the app that owns its URI.
	// Its generated layout and data already ride on the chat turn, and any
	// configured widget for this app can be resolved from its own tools.
	const widgetRead =
		!requestedToolName && isTrustedBrowserBridge(request.headers)
			? await readBody()
			: null;
	const ownWidgetPrefix = `ui://widgets/mcp-app/${resolvedApp.app.slug}/r/`;
	const widgetUri = isRecord(widgetRead?.params) ? widgetRead.params.uri : null;
	const ownWidgetRead =
		widgetRead?.method === "resources/read" &&
		typeof widgetUri === "string" &&
		widgetUri.startsWith(ownWidgetPrefix) &&
		/^[a-z0-9-]+\.html$/.test(widgetUri.slice(ownWidgetPrefix.length));
	// A gateway with a unique, eligible root catalog tool already knows
	// native transport is available. Aggregate names are prefixed, so they
	// cannot change either unprefixed catalog descriptor in get_info.
	const rootNativeBootstrap =
		requestedToolName === "get_info" &&
		cachedData.tools.some(
			(tool) =>
				isNativeCatalogTool(tool) &&
				shouldBypassCodeModeForCaller(
					callerIdentity,
					tool.toolId,
					cachedData.tools,
				),
		);
	const aggregateNamespaces =
		ownWidgetRead ||
		rootNativeBootstrap ||
		(multiOrgResource &&
			(requestedToolName === "get_info" || requestedToolName === undefined))
			? new Set<string>()
			: (requestedCodeModeNamespaces ??
				directToolCallNamespaces(
					requestedToolName,
					requestedToolName
						? await extractDirectToolCallArguments(request)
						: {},
					cachedData.tools,
				));
	// A programmatic direct call to a first-class home/kernel surface tool — e.g. a
	// skill-runtime goal-loop calling `ask` through the env.MCP bridge —
	// does not need the aggregate-app fan-out (the home surface is mounted
	// separately below, and `home__*`/`kernel__*` tools never come from the
	// aggregate). Skipping the fan-out removes the cold multi-second aggregate build
	// from the hot path for those direct calls. Operator/Code Mode/oauth callers and
	// aggregate-tool calls are unaffected (they don't satisfy the bypass).
	const directHomeKernelCall =
		!["home__read_turn_context", "home__read_work_boundary"].includes(
			requestedToolName ?? "",
		) && isDirectHomeKernelCall(callerIdentity, requestedToolName);
	return {
		cachedData,
		requestedCodeModeNamespaces,
		aggregateNamespaces,
		directHomeKernelCall,
	};
}

export async function hydrateMcpRequestCatalog({
	request,
	resolvedApp,
	env,
	ctx,
	callerIdentity,
	multiOrgResource,
	multiOrgSelection,
	requestedToolName,
	connectTaskRequest,
	taskBody,
	readBody,
	exposeHomeSurface,
	preparedCatalog,
}: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	callerIdentity: CallerIdentity | undefined;
	multiOrgResource: boolean;
	multiOrgSelection: MultiOrgMcpSelection | null | undefined;
	requestedToolName: string | undefined;
	connectTaskRequest: boolean;
	taskBody: Awaited<ReturnType<McpRequestEnvelope["readBody"]>>;
	readBody: McpRequestEnvelope["readBody"];
	exposeHomeSurface: boolean;
	preparedCatalog: Awaited<ReturnType<typeof prepareMcpRequestCatalog>>;
}) {
	let { cachedData } = preparedCatalog;
	const {
		requestedCodeModeNamespaces,
		aggregateNamespaces,
		directHomeKernelCall,
	} = preparedCatalog;

	// `upstreamMcpUrl` is retained only as stale-config detection. Runtime
	// App-level upstream URL execution is disabled: catalog installs must sync every
	// upstream tool into D1 app_tools rows through syncCatalogToolsToApp.
	const upstreamMcpUrl = cachedData?.metadata?.mcpConfig?.upstreamMcpUrl as
		| string
		| undefined;
	if (upstreamMcpUrl) {
		if (cachedData.tools.length === 0) {
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					error: {
						code: -32000,
						message:
							"Full-app upstream proxy mode is disabled. Run catalog.sync_catalog_tools_to_app to sync upstream tools into app_tools.",
					},
					id: null,
				}),
				{ status: 409, headers: { "Content-Type": "application/json" } },
			);
		}
		console.warn(
			`[MCP] App ${resolvedApp.app.slug} still has upstreamMcpUrl configured, but runtime proxying is disabled; serving ${cachedData.tools.length} forked D1 tools.`,
		);
	}

	// Org-wide aggregation — merge tools from multiple D1-backed source apps.
	const configuredAggregateApps: AggregateAppEntry[] = multiOrgResource
		? (multiOrgSelection?.organizations ?? []).map((organization) => ({
				slug: organization.gatewaySlug,
				prefix: organization.gatewaySlug,
				organizationId: organization.organizationId,
				organizationMount: true,
			}))
		: withAggregateHostOrganization(
				(cachedData?.metadata?.mcpConfig?.aggregateApps as
					| AggregateAppEntry[]
					| undefined) ?? [],
				resolvedApp.app.organizationId,
			);
	// Host-level connection overrides (connectionProviderId + label/scope/scopes)
	// default into every aggregate entry so `-{tenant}` provider variants don't
	// need per-entry copies of the host credential binding. Explicit entry
	// values still win.
	const aggregateApps = multiOrgResource
		? configuredAggregateApps
		: applyHostConnectionDefaultsToAggregateEntries(
				ensurePlatformOperatorAggregateApps(
					resolvedApp.app.slug,
					configuredAggregateApps,
				),
				cachedData?.metadata?.mcpConfig ?? null,
			);
	const nativeDescribe =
		requestedToolName === "get_native_tool_schema" &&
		cachedData.tools.some(
			(tool) => tool.toolId === requestedToolName && isNativeCatalogTool(tool),
		);
	const useGatewayIndex =
		!multiOrgResource &&
		(requestedToolName === "code" || nativeDescribe) &&
		cachedData.metadata?.mcpConfig?.codeMode === true &&
		aggregateNamespaces?.size !== 0 &&
		aggregateApps.length > 0;
	const filteredAggregateApps = filterAggregateAppsForCodeNamespaces(
		aggregateApps,
		aggregateNamespaces,
		cachedData?.metadata?.mcpConfig?.codeModeNamespaces as
			| Record<string, string>
			| undefined,
	).map((entry) =>
		// Native describe shares the compact registry and loads the selected
		// definition through the same revision check as Code Mode.
		requestedToolName === "get_info" ||
		(useGatewayIndex && (!nativeDescribe || !entry.organizationId))
			? { ...entry, projection: "contract" as const }
			: entry,
	);
	let codeModeCatalogComplete =
		aggregateNamespaces === null && !directHomeKernelCall;
	// Connect reads the compact index. Program syntax can select SDK bindings,
	// but must never select a full cross-organization schema graph. A program
	// that reaches no provider namespace and no discovery (`async () => 1`)
	// skips it: indexing ~20k tools cost about a second per trivial call.
	const upstreamTaskRequest =
		connectTaskRequest &&
		isRecord(taskBody?.params) &&
		typeof taskBody.params.taskId === "string" &&
		taskBody.params.taskId.startsWith("upstream-");
	const useDiscoveryIndex =
		multiOrgResource &&
		(!!requestedToolName || upstreamTaskRequest) &&
		requestedToolName !== "get_info" &&
		requestedCodeModeNamespaces?.size !== 0 &&
		!directHomeKernelCall;
	const discoveryMounts = useDiscoveryIndex
		? selectDiscoveryMounts(
				aggregateApps,
				cachedData.metadata?.mcpConfig?.codeModeNamespaces
					? null
					: aggregateNamespaces,
			)
		: [];
	// Release warm full schemas before reading and decoding the compact index.
	if (useDiscoveryIndex) releaseAggregateSchemaCaches();
	const activation =
		useDiscoveryIndex || (useGatewayIndex && filteredAggregateApps.length > 0)
			? await readAggregateActivationEpoch(env, ctx)
			: undefined;
	// Emit before loading graphs: an exceededMemory kill never reaches the
	// aggregate summary. Counts identify the branch without recording programs.
	if (multiOrgResource) {
		console.log(
			JSON.stringify({
				_cm: "aggregate",
				event: "hydration_plan",
				mode: directHomeKernelCall
					? "home"
					: useDiscoveryIndex
						? "shards"
						: "targeted",
				configuredAppCount: aggregateApps.length,
				filteredAppCount: useDiscoveryIndex
					? discoveryMounts.length
					: filteredAggregateApps.length,
				namespaceCount: aggregateNamespaces?.size ?? null,
				activationCacheable: activation?.cacheable ?? null,
				retainedToolRows: aggregateSurfaceRetainedRows(),
			}),
		);
	}
	const shardDiscovery =
		useDiscoveryIndex && activation?.cacheable
			? await loadDiscoveryShards(
					env,
					discoveryMounts,
					new Set(),
					activation.value,
				)
			: null;
	const hydratedAggregateApps = useDiscoveryIndex ? [] : filteredAggregateApps;
	// Missing shards rebuild serially in a separate invocation while the
	// previous shard of each mount is served. A mount with no readable shard
	// (never built, or its read timed out) is left out of this response, which
	// still serves every other mount's index. Fail closed only when no mount has
	// one, instead of falling back to a giant live catalog.
	const refreshEntries = shardDiscovery
		? [
				...shardDiscovery.hydrate,
				...shardDiscovery.rebuild,
				...(shardDiscovery.refresh ? [shardDiscovery.refresh] : []),
			]
		: discoveryMounts;
	if (activation?.cacheable && refreshEntries.length)
		refreshDiscoveryShards(
			{
				entries: refreshEntries,
				activationEpoch: activation.value,
				rootSlug: resolvedApp.app.slug,
			},
			ctx,
			(refresh) =>
				aggregateAndPrefixTools(
					[{ ...refresh, projection: "contract" }],
					env,
					new Set(),
					ctx,
					resolvedApp.app.slug,
					activation,
					false,
				),
			aggregateForegroundReady(ctx),
		);
	if (
		useDiscoveryIndex &&
		(!shardDiscovery ||
			(shardDiscovery.hydrate.length && !shardDiscovery.tools.length))
	) {
		return Response.json(
			{
				jsonrpc: "2.0",
				id: (await readBody())?.id ?? null,
				error: {
					code: -32000,
					message: "The discovery index is refreshing. Retry shortly.",
				},
			},
			{
				status: 503,
				headers: {
					"Retry-After": "5",
					"X-Tedix-Failure-Reason": "discovery_index_refreshing",
				},
			},
		);
	}
	if (
		(hydratedAggregateApps.length || shardDiscovery) &&
		!directHomeKernelCall
	) {
		const loadAggregate = async () => {
			const surface = hydratedAggregateApps.length
				? await aggregateAndPrefixTools(
						hydratedAggregateApps,
						env,
						new Set(),
						ctx,
						resolvedApp.app.slug,
						activation,
						!multiOrgResource,
					)
				: { tools: [], resources: [], resourceTemplates: [], prompts: [] };
			return shardDiscovery
				? {
						...surface,
						tools: [...surface.tools, ...shardDiscovery.tools],
						toolScopes: { ...shardDiscovery.toolScopes, ...surface.toolScopes },
						degraded: surface.degraded || shardDiscovery.degraded,
					}
				: surface;
		};
		let aggregatedSurface = await loadAggregate();
		for (
			let attempt = 1;
			aggregateNamespaces &&
			hydratedAggregateApps.length > 0 &&
			aggregatedSurface.degraded &&
			attempt < SELECTIVE_AGGREGATE_HYDRATION_ATTEMPTS;
			attempt++
		) {
			console.warn(
				JSON.stringify({
					_cm: "aggregate",
					event: "selective_hydration_retry",
					appSlug: resolvedApp.app.slug,
					attempt,
				}),
			);
			aggregatedSurface = await loadAggregate();
		}
		codeModeCatalogComplete &&= !aggregatedSurface.degraded;
		if (
			aggregatedSurface.tools.length > 0 ||
			aggregatedSurface.resources.length > 0 ||
			aggregatedSurface.resourceTemplates.length > 0 ||
			aggregatedSurface.prompts.length > 0
		) {
			const mountToolScopes = multiOrgResource
				? aggregatedSurface.toolScopes
				: undefined;
			cachedData = {
				...cachedData,
				...(mountToolScopes && Object.keys(mountToolScopes).length > 0
					? {
							metadata: withMountToolScopes(
								cachedData.metadata,
								mountToolScopes,
							),
						}
					: {}),
				tools: [
					...cachedData.tools,
					...withRetiredToolAliases(aggregatedSurface.tools),
				],
				catalogResources: multiOrgResource
					? []
					: [
							...(cachedData.catalogResources ?? []),
							...aggregatedSurface.resources,
						],
				catalogResourceTemplates: multiOrgResource
					? []
					: [
							...(cachedData.catalogResourceTemplates ?? []),
							...aggregatedSurface.resourceTemplates,
						],
				catalogPrompts: multiOrgResource
					? []
					: [
							...(cachedData.catalogPrompts ?? []),
							...aggregatedSurface.prompts,
						],
			};
			const shardSources = shardDiscovery
				? ` and ${shardDiscovery.mountReadCount} discovery shard mounts`
				: "";
			console.log(
				`[MCP] Aggregated ${aggregatedSurface.tools.length} tools, ${aggregatedSurface.resources.length} resources, ${aggregatedSurface.resourceTemplates.length} resource templates from ${hydratedAggregateApps.length} apps${shardSources} into ${resolvedApp.app.slug}`,
			);
		}
	}

	const configuredAggregateTedis = await withSelfTediSkills({
		entries: multiOrgResource
			? undefined
			: (cachedData?.metadata?.mcpConfig?.aggregateTedis as
					| AggregateTediEntry[]
					| undefined),
		caller: callerIdentity,
		organizationId: resolvedApp.app.organizationId,
		env,
	});
	const aggregateTedis = filterAggregateTedisForCodeNamespaces(
		configuredAggregateTedis,
		aggregateNamespaces,
	);
	// Tedis not on the explicit list, already hydrated by the API. Resolved only
	// for a Code Mode program that calls a namespace nothing else serves.
	const defaultCallableTedis =
		requestedToolName === "code" && !multiOrgResource
			? await resolveDefaultCallableTedis({
					entries: configuredAggregateTedis,
					caller: callerIdentity,
					organizationId: resolvedApp.app.organizationId,
					env,
					calledNamespaces:
						await extractDirectlyCalledCodeModeNamespaces(request),
					tools: cachedData.tools,
					mcpConfig: cachedData.metadata?.mcpConfig,
				})
			: [];
	// Hydrated aggregate tedis (D1 tediId + runtime kind). Captured here so the
	// completion/complete handler (below) can complete tedi-targeting arguments
	// from the same resolved set the `tedi:*` tools were built from.
	let hydratedAggregateTedis: AggregateTediEntry[] = [];
	if (
		(aggregateTedis?.length || defaultCallableTedis.length) &&
		!directHomeKernelCall
	) {
		// Hydrate runtime_kind from D1 so the aggregator can hide
		// container-only tools when an isolate tedi is in the surface.
		// Operators don't annotate runtime_kind in metadata — it's
		// authoritative in the `tedis` table.
		const hydratedTedis = [
			...(await hydrateAggregateRuntimeKinds(aggregateTedis ?? [], env)),
			...defaultCallableTedis,
		];
		hydratedAggregateTedis = hydratedTedis;
		codeModeCatalogComplete &&=
			hydratedTedis.length ===
			(aggregateTedis?.length ?? 0) + defaultCallableTedis.length;
		const { buildAggregateTediTools } = await import("./mcp/aggregate-tedis");
		const tediTools = buildAggregateTediTools(hydratedTedis, env);
		if (tediTools.length > 0) {
			cachedData = {
				...cachedData,
				tools: [...cachedData.tools, ...tediTools],
				// The policy mount resolver reads these from the request context.
				...(defaultCallableTedis.length > 0 ? { defaultCallableTedis } : {}),
			};
			console.log(
				`[MCP] Aggregated ${tediTools.length} tedi tools from ${hydratedTedis.length} tedis into ${resolvedApp.app.slug}`,
			);
		}
	}

	// First-class "home" namespace (docs/engineering/product/tedix-os.md): expose
	// the kernel as org-scoped `home__*` tools on org aggregate surfaces so an
	// operator can drive and converse with Home directly — not under a borrowed
	// tedi identity. Caller org rides the X-Tedix-Org-Id header (set in
	// handler.ts) and is enforced server-side by resolveOrganizationId, so no
	// tediId is ever attached and no ORG_INJECT_ROUTERS entry is required.
	if (exposeHomeSurface) {
		cachedData = {
			...cachedData,
			tools: removeProjectedKernelConversationLifecycleTools(cachedData.tools),
		};
		const { buildHomeSurfaceTools } = await import("./mcp/home-surface-tools");
		const homeSurfaceTools = buildHomeSurfaceTools();
		if (homeSurfaceTools.length > 0) {
			cachedData = {
				...cachedData,
				tools: [...cachedData.tools, ...homeSurfaceTools],
			};
			console.log(
				`[MCP] Added ${homeSurfaceTools.length} first-class home__* tools to ${resolvedApp.app.slug}`,
			);
		}
	}

	// Tedis can read their inbox and outbox. The audit requires a human
	// owner/admin or an external agent holding the filtered Work's Attempt.
	if (
		callerIdentity?.tediId &&
		(callerIdentity.authType === "tedi" ||
			callerIdentity.authType === "service")
	) {
		cachedData = {
			...cachedData,
			tools: cachedData.tools.filter(
				(tool) => tool.config?.endpoint !== "workInteractions/listAudit",
			),
		};
	}

	return {
		cachedData,
		requestedCodeModeNamespaces,
		aggregateApps,
		filteredAggregateApps,
		shardDiscovery,
		loadGatewayTool:
			useGatewayIndex && activation
				? (tool: InternalAppTool) =>
						loadGatewayToolDefinition(tool, env, ctx, activation)
				: undefined,
		hydratedAggregateTedis,
		codeModeCatalogComplete,
	};
}

export type McpRequestCatalog = Exclude<
	Awaited<ReturnType<typeof hydrateMcpRequestCatalog>>,
	Response
>;

export function buildMcpRequestListTransform(
	cachedData: CachedAppData,
	request: Request,
	requestBody: Awaited<ReturnType<McpRequestEnvelope["readBody"]>>,
	deployment: CloudflareEnv["GIT_SHA"],
	callerIdentity: CallerIdentity | undefined,
) {
	const catalogVersionScope =
		requestBody?.method === "tools/list"
			? { deployment, scopes: callerIdentity?.scopes }
			: undefined;
	return mcpToolsListResultTransform(
		requestBody?.method === "tools/list"
			? cachedData.tools.map(withWorkReadDetail)
			: cachedData.tools,
		cachedData.metadata?.mcpConfig as Record<string, unknown> | undefined,
		request.headers,
		catalogVersionScope,
	);
}
