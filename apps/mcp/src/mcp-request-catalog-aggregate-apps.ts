import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readAggregateActivationEpoch } from "./aggregate-activation-epoch";
import { loadDiscoveryShards } from "./aggregate-discovery-shard-lookup";
import { refreshDiscoveryShards } from "./aggregate-discovery-shard-refresh";
import { loadGatewayToolDefinition } from "./aggregate-gateway-index";
import {
	applyHostConnectionDefaultsToAggregateEntries,
	withAggregateHostOrganization,
	withMountToolScopes,
} from "./aggregate-host-defaults";
import { foregroundResponseReady } from "./foreground-response";
import { aggregateAndPrefixTools } from "./aggregate-surface";
import {
	aggregateSurfaceRetainedRows,
	releaseAggregateSchemaCaches,
} from "./aggregate-surface-cache";
import type { AggregateAppEntry, InternalAppTool } from "./aggregate-types";
import {
	filterAggregateAppsForCodeNamespaces,
	selectDefaultOrganizationMounts,
	selectDiscoveryMounts,
} from "./codemode-targeting";
import { extractBoundedCodeModeProgram } from "./codemode-request-extractors";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import type { McpRequestEnvelope } from "./mcp-request-trace";
import type { CachedAppData } from "./mcp/app-context-cache";
import { isNativeCatalogTool } from "./mcp/native-catalog-tools";
import {
	PRE_TOOL_COLD_CATALOG_DEADLINE_MS,
	requestPhaseTimings,
} from "./mcp/phase-timings";
import { ensurePlatformOperatorAggregateApps } from "./mcp/platform-operator-aggregation";
import { withRetiredToolAliases } from "./mcp/with-retired-tool-aliases";
import { withoutPlatformToolCopies } from "./mcp/without-platform-tool-copies";
import type { ResolvedApp } from "./resolution-types";

// A targeted Code Mode request hydrates only the namespace its program names.
// If that one read hits a fast transient, returning the degraded surface makes
// the namespace disappear and the sandbox cannot run. Rebuild once before
// executing the program. Each rebuild retains the existing 12s per-entry cap;
// discovery/full-surface hydration stays single-attempt to avoid multiplying a
// wide fan-out, and persistent failure still reaches the existing diagnostic.
const SELECTIVE_AGGREGATE_HYDRATION_ATTEMPTS = 2;

export async function hydrateRequestAggregateApps({
	cachedData,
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
	defaultOrganizationId,
}: {
	cachedData: CachedAppData;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	multiOrgResource: boolean;
	multiOrgSelection: MultiOrgMcpSelection | null | undefined;
	requestedToolName: string | undefined;
	connectTaskRequest: boolean;
	taskBody: Awaited<ReturnType<McpRequestEnvelope["readBody"]>>;
	readBody: McpRequestEnvelope["readBody"];
	requestedCodeModeNamespaces: ReadonlySet<string> | null;
	aggregateNamespaces: Set<string> | null;
	directHomeKernelCall: boolean;
	/** Where Connect runs Tedix's own tools when a call names no organization. */
	defaultOrganizationId: string | undefined;
}) {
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
				resolvedApp.app,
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
	// A search that names a namespace still matches parameter names, so it keeps
	// the full rows. An unfiltered one ranks names and descriptions: a cold
	// tedix-unified search over full rows took up to 19 s of CPU and missed the
	// pre-tool deadline (26 Dec 2026), against 1-3 s for compact rows.
	const nativeCatalogRead =
		(requestedToolName === "get_native_tool_schema" ||
			(requestedToolName === "search_native_tools" &&
				aggregateNamespaces === null)) &&
		cachedData.tools.some(
			(tool) => tool.toolId === requestedToolName && isNativeCatalogTool(tool),
		);
	// A direct aggregate call (`tedix__list_work_items`) runs one tool, so it
	// reads the compact rows too and loads that tool's definition. The full rows
	// are about five times larger; parsing them for one call held the isolate for
	// up to 1.5 s and made its neighbours miss the pre-tool deadline (27 Dec
	// 2026). `home__*` composites run other loaded tools and keep the full rows.
	const directAggregateCall =
		requestedToolName !== undefined &&
		requestedToolName.indexOf("__") > 0 &&
		!/^(?:home|kernel)__/.test(requestedToolName) &&
		!!aggregateNamespaces?.size;
	const useGatewayIndex =
		!multiOrgResource &&
		(requestedToolName === "code" ||
			nativeCatalogRead ||
			directAggregateCall) &&
		cachedData.metadata?.mcpConfig?.codeMode === true &&
		aggregateNamespaces?.size !== 0 &&
		aggregateApps.length > 0;
	const selectedAggregateApps = filterAggregateAppsForCodeNamespaces(
		aggregateApps,
		aggregateNamespaces,
		cachedData?.metadata?.mcpConfig?.codeModeNamespaces as
			| Record<string, string>
			| undefined,
	);
	const filteredAggregateApps = selectedAggregateApps.map((entry) =>
		// Native catalog reads and direct calls share the compact registry and
		// load selected definitions through the same revision check as Code Mode.
		requestedToolName === "get_info" ||
		(useGatewayIndex && (requestedToolName === "code" || !entry.organizationId))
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
	const namespacesOverridden = Boolean(
		cachedData.metadata?.mcpConfig?.codeModeNamespaces,
	);
	const discoveryMounts = !useDiscoveryIndex
		? []
		: ((requestedToolName === "code" && !namespacesOverridden
				? selectDefaultOrganizationMounts(
						aggregateApps,
						await extractBoundedCodeModeProgram(await readBody()),
						defaultOrganizationId,
					)
				: null) ??
			selectDiscoveryMounts(
				aggregateApps,
				namespacesOverridden ? null : aggregateNamespaces,
			));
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
	let shardDiscovery =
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
	if (activation?.cacheable && refreshEntries.length) {
		const refreshMounts = (
			entries: AggregateAppEntry[],
			ready?: Promise<void>,
		) =>
			refreshDiscoveryShards(
				{
					entries,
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
				ready,
			);
		// With no previous copy, wait for one compact shard, never a serial
		// rebuild of every organization. Re-read only the authorized selection.
		if (shardDiscovery?.hydrate.length && !shardDiscovery.tools.length) {
			requestPhaseTimings(ctx).extendDeadline(
				PRE_TOOL_COLD_CATALOG_DEADLINE_MS,
			);
			await refreshMounts([refreshEntries.shift()!]);
			shardDiscovery = await loadDiscoveryShards(
				env,
				discoveryMounts,
				new Set(),
				activation.value,
			);
		}
		if (refreshEntries.length)
			void refreshMounts(refreshEntries, foregroundResponseReady(ctx));
	}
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
		const loadAggregate = () =>
			aggregateAndPrefixTools(
				hydratedAggregateApps,
				env,
				new Set(),
				ctx,
				resolvedApp.app.slug,
				activation,
				!multiOrgResource,
			);
		let aggregatedSurface = shardDiscovery
			? {
					tools: shardDiscovery.tools,
					toolScopes: shardDiscovery.toolScopes,
					degraded: shardDiscovery.degraded,
					resources: [],
					resourceTemplates: [],
					prompts: [],
				}
			: await loadAggregate();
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
			const mountedTools = withRetiredToolAliases(aggregatedSurface.tools);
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
					...withoutPlatformToolCopies(
						cachedData.tools,
						mountedTools,
						requestedToolName,
					),
					...mountedTools,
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
		}
	}

	const loadGatewayTool = async (tool: InternalAppTool) => {
		try {
			return await loadGatewayToolDefinition(tool, env, ctx, activation!);
		} catch (error) {
			if (!directAggregateCall) throw error;
			// A direct caller cannot search again for a changed row, and used to be
			// served from the full snapshot. Keep that when one definition is
			// unavailable or newer than the compact row.
			const { tools } = await aggregateAndPrefixTools(
				selectedAggregateApps,
				env,
				new Set(),
				ctx,
				resolvedApp.app.slug,
				activation,
			);
			const full = withRetiredToolAliases(tools).find(
				(row) => row.toolId === tool.toolId,
			);
			if (!full) throw error;
			return full;
		}
	};

	return {
		cachedData,
		aggregateApps,
		filteredAggregateApps,
		shardDiscovery: shardDiscovery !== null,
		loadGatewayTool:
			useGatewayIndex && activation ? loadGatewayTool : undefined,
		codeModeCatalogComplete,
	};
}
