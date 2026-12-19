import { resolveDefaultCallableTedis } from "./aggregate-default-tedis";
import { withSelfTediSkills } from "./aggregate-self-tedi";
import { extractDirectlyCalledCodeModeNamespaces } from "./codemode-request-extractors";
import { filterAggregateTedisForCodeNamespaces } from "./codemode-targeting";
import type { MultiOrgMcpSelection } from "./human-mcp-grant";
import { hydrateRequestAggregateApps } from "./mcp-request-catalog-aggregate-apps";
import type { prepareMcpRequestCatalog } from "./mcp-request-catalog-prepare";
import { hydrateAggregateRuntimeKinds } from "./mcp-request-tedis";
import type { McpRequestEnvelope } from "./mcp-request-trace";
// Keep the generated tedi catalog off the startup path.
import type { AggregateTediEntry } from "./mcp/aggregate-tedis";
import type { CallerIdentity } from "./mcp/caller-identity";
import { removeProjectedKernelConversationLifecycleTools } from "./mcp/home-surface";
import type { ResolvedApp } from "./resolution-types";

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
	const {
		cachedData: preparedAppData,
		requestedCodeModeNamespaces,
		aggregateNamespaces,
		directHomeKernelCall,
	} = preparedCatalog;

	// `upstreamMcpUrl` is retained only as stale-config detection. Runtime
	// App-level upstream URL execution is disabled: catalog installs must sync every
	// upstream tool into D1 app_tools rows through syncCatalogToolsToApp.
	const upstreamMcpUrl = preparedAppData.metadata?.mcpConfig?.upstreamMcpUrl as
		| string
		| undefined;
	if (upstreamMcpUrl) {
		if (preparedAppData.tools.length === 0) {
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
			`[MCP] App ${resolvedApp.app.slug} still has upstreamMcpUrl configured, but runtime proxying is disabled; serving ${preparedAppData.tools.length} forked D1 tools.`,
		);
	}

	// Aggregate app hydration leaves the tedi config unchanged, so the
	// caller's own tedi lookup runs beside it rather than after it. A call that
	// mounts no aggregate tedi does not need it.
	const configuredTediEntries = multiOrgResource
		? undefined
		: (preparedAppData?.metadata?.mcpConfig?.aggregateTedis as
				| AggregateTediEntry[]
				| undefined);
	const aggregateLoad = hydrateRequestAggregateApps({
		cachedData: preparedAppData,
		resolvedApp,
		env,
		ctx,
		multiOrgResource,
		multiOrgSelection,
		requestedToolName,
		connectTaskRequest,
		taskBody,
		readBody,
		requestedCodeModeNamespaces,
		aggregateNamespaces,
		directHomeKernelCall,
	});
	const configuredTedis =
		aggregateNamespaces?.size === 0 && requestedToolName !== "code"
			? Promise.resolve(configuredTediEntries)
			: withSelfTediSkills({
					entries: configuredTediEntries,
					caller: callerIdentity,
					organizationId: resolvedApp.app.organizationId,
					env,
					ctx,
					catalogReady:
						requestedToolName === "search_native_tools"
							? aggregateLoad
							: undefined,
				});
	const aggregate = await aggregateLoad;
	if (aggregate instanceof Response) return aggregate;
	let { cachedData, codeModeCatalogComplete } = aggregate;

	const configuredAggregateTedis = await configuredTedis;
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
			...(await hydrateAggregateRuntimeKinds(aggregateTedis ?? [], env, ctx)),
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
		aggregateApps: aggregate.aggregateApps,
		filteredAggregateApps: aggregate.filteredAggregateApps,
		shardDiscovery: aggregate.shardDiscovery,
		loadGatewayTool: aggregate.loadGatewayTool,
		hydratedAggregateTedis,
		codeModeCatalogComplete,
	};
}

export type McpRequestCatalog = Exclude<
	Awaited<ReturnType<typeof hydrateMcpRequestCatalog>>,
	Response
>;
