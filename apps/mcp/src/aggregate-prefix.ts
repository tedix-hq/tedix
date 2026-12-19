import { withAggregateConnectionProvider } from "./aggregate-host-defaults";
import type {
	AggregateAppEntry,
	InternalAppTool,
	InternalResolveResult,
} from "./aggregate-types";
import {
	mountedAppToolScopes,
	organizationAppNamespace,
	organizationMountToolScopes,
} from "./mcp/aggregate-namespaces";
import { ensurePlatformOperatorAggregateApps } from "./mcp/platform-operator-aggregation";
import { isPlatformAudienceTool } from "@tedix/mcp-shared/auth/tool-namespaces";

export async function prefixAggregateEntry({
	entry,
	resolved,
	env,
	visited,
	reason,
	activationEpoch,
	cacheable,
	ctx,
	retainNested,
	capturePolicyMountPath,
	policyToolId,
	snapshotNested = true,
}: {
	entry: AggregateAppEntry;
	resolved: InternalResolveResult;
	env: CloudflareEnv;
	visited: Set<string>;
	reason: "cold" | "revalidate";
	activationEpoch: string;
	cacheable: boolean;
	ctx: ExecutionContext | undefined;
	retainNested: boolean;
	capturePolicyMountPath: boolean;
	policyToolId: string | undefined;
	snapshotNested?: boolean;
}) {
	const {
		tools,
		appId: sourceAppId,
		appSlug: resolvedAppSlug,
		organizationId: sourceOrganizationId,
		upstreamMcpUrl,
		aggregateApps: nestedAggregateApps,
		tenantMcpBinding,
		connectionLabel: appConnectionLabel,
		connectionInstanceId: appConnectionInstanceId,
		connectionProviderId: appConnectionProviderId,
		connectionScope: appConnectionScope,
		connectionScopes: appConnectionScopes,
		catalogResources: appCatalogResources,
		catalogResourceTemplates: appCatalogResourceTemplates,
		catalogPrompts: appCatalogPrompts,
		forwardedQueryParams: appForwardedQueryParams,
		resolutionFailed,
		toolScopes: appToolScopes,
		embeddedHostDelegation: sourceEmbeddedHostDelegation,
	} = resolved;
	if (resolutionFailed) {
		return {
			tools: [],
			resources: [],
			resourceTemplates: [],
			prompts: [],
			degraded: true,
		};
	}
	const prefix = entry.prefix ?? entry.slug;
	const gatewayIndex = entry.projection === "contract" && !entry.organizationId;
	const routingLabel = !appConnectionProviderId
		? (entry.inheritedRoutingLabel ?? appConnectionLabel ?? undefined)
		: undefined;
	const forwardedQueryParams =
		entry.forwardedQueryParams ?? appForwardedQueryParams ?? undefined;

	// A tool with no recorded write capability is withheld, not exposed:
	// the rule only ever admits what is positively known to be a read.
	const mountable = tools.filter(
		(tool) =>
			(!entry.readOnly || tool.writeCapability === "read") &&
			!(entry.tenantMount && isPlatformAudienceTool(tool)),
	);
	// The source app's current slug. An id-linked entry may still store the
	// slug the app had when it was linked.
	const sourceSlug = resolvedAppSlug ?? entry.slug;
	// Nested entries live in this source app's `aggregateApps`, so its
	// organization is their host for the id ownership rule. Without a
	// resolved organization an id-linked nested entry resolves to nothing.
	const nestedHostOrganizationId = sourceOrganizationId ?? undefined;
	const nestedEntries = ensurePlatformOperatorAggregateApps(
		sourceSlug,
		nestedAggregateApps ?? [],
	).map((sub) => {
		const binding =
			tenantMcpBinding?.sourceAppId === sub.appId &&
			tenantMcpBinding?.organizationId === sourceOrganizationId
				? tenantMcpBinding
				: undefined;
		const providerId =
			binding?.providerId ??
			entry.connectionProviderId ??
			sub.connectionProviderId ??
			appConnectionProviderId;
		const subAccount =
			(!sub.connectionProviderId || sub.connectionProviderId === providerId) &&
			"connectionInstanceId" in sub
				? sub.connectionInstanceId
				: undefined;
		const appProviderMatches =
			!!appConnectionProviderId && appConnectionProviderId === providerId;
		const appAccount = appProviderMatches ? appConnectionInstanceId : undefined;
		return {
			slug: sub.slug,
			...(typeof sub.appId === "string" && sub.appId
				? {
						appId: sub.appId,
						...(nestedHostOrganizationId
							? { hostOrganizationId: nestedHostOrganizationId }
							: {}),
					}
				: {}),
			organizationId: entry.organizationId,
			toolIds: sub.toolIds,
			endpointPrefixes: sub.endpointPrefixes,
			...(entry.projection ? { projection: entry.projection } : {}),
			readOnly: entry.readOnly === true || sub.readOnly === true,
			...(sub.tenantMount ? { tenantMount: true } : {}),
			// Apps inside a Connect organization mount keep their own
			// namespace; deeper nesting still groups under its parent.
			prefix: entry.organizationMount
				? organizationAppNamespace(prefix, sub)
				: prefix,
			connectionLabel:
				entry.connectionLabel ??
				sub.connectionLabel ??
				(appProviderMatches ? appConnectionLabel : undefined) ??
				undefined,
			inheritedRoutingLabel: routingLabel,
			connectionProviderId: providerId ?? undefined,
			connectionInstanceId:
				entry.connectionInstanceId ?? subAccount ?? appAccount,
			inheritedAccountDefault: entry.connectionInstanceId
				? entry.inheritedAccountDefault
				: !subAccount && Boolean(appAccount),
			connectionScope: entry.connectionInstanceId
				? entry.connectionScope
				: subAccount
					? sub.connectionScope
					: appAccount
						? (appConnectionScope ?? undefined)
						: (entry.connectionScope ??
							sub.connectionScope ??
							(appProviderMatches && !appConnectionInstanceId
								? appConnectionScope
								: undefined) ??
							undefined),
			connectionScopes:
				entry.connectionScopes ??
				sub.connectionScopes ??
				(appProviderMatches ? appConnectionScopes : undefined) ??
				undefined,
			...(binding
				? {
						tenantMcpBinding: binding,
						connectionInstanceId: appAccount,
						inheritedAccountDefault: Boolean(appAccount),
						connectionScope: appConnectionScope ?? undefined,
						connectionScopes: appConnectionScopes ?? undefined,
					}
				: {}),
			forwardedQueryParams:
				entry.forwardedQueryParams ??
				sub.forwardedQueryParams ??
				appForwardedQueryParams ??
				undefined,
		};
	});
	// Connect evaluates scopes against its own config. Carry the selected
	// organization's reviewed scopes to the namespaces Connect serves: the
	// gateway's per-app keys, and each mounted app's own per-tool keys.
	const entryToolScopes: Record<string, string[]> = {
		...(entry.organizationId && !entry.organizationMount
			? mountedAppToolScopes(
					prefix,
					mountable.map((tool) => tool.toolId),
					appToolScopes,
				)
			: {}),
		...(entry.organizationMount
			? organizationMountToolScopes(
					prefix,
					ensurePlatformOperatorAggregateApps(
						sourceSlug,
						nestedAggregateApps ?? [],
					),
					appToolScopes,
				)
			: {}),
	};
	// Nested graphs re-enter the cached/uncached loaders, which import this
	// module, so they load lazily.
	const loadNestedSurface = async () => {
		const nestedVisited = new Set(visited);
		// Record the source by current slug and by id so a cycle is caught
		// whichever way a descendant links back to it.
		if (!entry.appId) nestedVisited.add(entry.slug);
		nestedVisited.add(sourceSlug);
		if (sourceAppId) nestedVisited.add(sourceAppId);
		// Cold loads of transient roots reuse nested L2 snapshots. A refresh,
		// or a root that stores its own snapshot, rebuilds from source
		// definitions like a revalidation: a cold tedix-unified build that also
		// serialized and wrote each nested graph exceeded the CPU limit
		// (19 Dec 2026). Nested keys are read only when that root snapshot is
		// missing.
		if (reason === "revalidate" || !snapshotNested) {
			const { aggregateAndPrefixToolsUncached } =
				await import("./aggregate-tools-uncached");
			return aggregateAndPrefixToolsUncached(
				nestedEntries,
				env,
				nestedVisited,
				reason,
				undefined,
				activationEpoch,
				cacheable,
				ctx,
				retainNested,
				false,
				undefined,
				false,
			);
		}
		const { aggregateAndPrefixToolsCached } =
			await import("./aggregate-tools-cached");
		return aggregateAndPrefixToolsCached(
			nestedEntries,
			env,
			nestedVisited,
			ctx,
			undefined,
			{ value: activationEpoch, cacheable },
			true,
			retainNested,
			capturePolicyMountPath,
			policyToolId,
		);
	};
	const prefixPolicyPath = (tools: InternalAppTool[]) =>
		capturePolicyMountPath
			? tools.map((tool) => ({
					...tool,
					policyMountAppIds:
						sourceAppId && tool.policyMountAppIds
							? [sourceAppId, ...tool.policyMountAppIds]
							: undefined,
				}))
			: tools;

	// D1 path: app has native tools stored in D1. A zero-tool proxy may
	// still expose the catalog resources/prompts inherited from its base app;
	// those surfaces must not prevent the nested aggregate below from loading
	// the base app's tools. The nested result carries the same catalog surface.
	if (
		mountable.length > 0 ||
		((!nestedAggregateApps || nestedAggregateApps.length === 0) &&
			(appCatalogResources.length > 0 ||
				appCatalogResourceTemplates.length > 0 ||
				appCatalogPrompts.length > 0))
	) {
		const effectiveLabel =
			entry.connectionLabel ?? routingLabel ?? appConnectionLabel ?? undefined;
		const effectiveConnectionProviderId =
			entry.connectionProviderId ?? appConnectionProviderId ?? undefined;
		const inheritedAccount =
			effectiveConnectionProviderId === appConnectionProviderId
				? appConnectionInstanceId
				: undefined;
		const effectiveConnectionInstanceId =
			entry.connectionInstanceId ?? inheritedAccount;
		const effectiveConnectionScope = entry.connectionInstanceId
			? (entry.connectionScope ?? appConnectionScope ?? undefined)
			: inheritedAccount
				? (appConnectionScope ?? undefined)
				: (entry.connectionScope ??
					(appConnectionInstanceId ? undefined : appConnectionScope) ??
					undefined);
		const effectiveConnectionScopes =
			entry.connectionScopes ?? appConnectionScopes ?? undefined;
		const d1Tools = mountable.map((tool): InternalAppTool => {
			const existingConfig =
				typeof tool.config === "object" && tool.config !== null
					? (tool.config as Record<string, unknown>)
					: {};
			let aggregateConfig = withAggregateConnectionProvider(existingConfig, {
				connectionProviderId: effectiveConnectionProviderId,
				connectionScope: effectiveConnectionScope,
				connectionScopes: effectiveConnectionScopes,
			});
			const binding = entry.tenantMcpBinding;
			if (
				existingConfig.tenantMcpEndpointRequired === true &&
				binding &&
				binding.sourceAppId === sourceAppId &&
				binding.organizationId === entry.hostOrganizationId
			) {
				aggregateConfig = {
					...aggregateConfig,
					mcpServerUrl: binding.endpoint,
					_tenantMcpBinding: binding,
					auth: {
						type: "connection",
						connectionId: binding.providerId,
						credentialScope: effectiveConnectionScope,
						scopes: effectiveConnectionScopes,
					},
				};
			}
			return {
				...tool,
				...(gatewayIndex
					? {
							gatewayIndexSource: {
								slug: entry.slug,
								appId: entry.appId,
								hostOrganizationId: entry.hostOrganizationId,
								toolId: tool.toolId,
							},
						}
					: {}),
				...(capturePolicyMountPath
					? { policyMountAppIds: sourceAppId ? [sourceAppId] : undefined }
					: {}),
				toolId: `${prefix}__${tool.toolId}`,
				title: `${prefix}__${tool.title}`,
				config: {
					...aggregateConfig,
					...(gatewayIndex ? { _discoveryShard: true } : {}),
					...(sourceAppId ? { _sourceAppId: sourceAppId } : {}),
					...(sourceEmbeddedHostDelegation
						? {
								_sourceEmbeddedHostDelegation: sourceOrganizationId ?? true,
							}
						: {}),
					_sourceAppSlug: sourceSlug,
					...(entry.organizationId
						? { _multiOrgOrganizationId: entry.organizationId }
						: {}),
					_sourceAuthRequired: tool.authRequired ?? false,
					_sourceVisibility: tool.visibility ?? "public",
					// _aggregateNamespace: when the aggregating entry sets `prefix`,
					// force resolveNamespace() to use it instead of deriving from
					// `endpoint`. Resolves namespace collisions when multiple
					// per-tenant proxies share the same endpoint domain (e.g.
					// several tenant content proxies all use `content/*`
					// endpoints).
					...(entry.prefix ? { _aggregateNamespace: entry.prefix } : {}),
					...(effectiveLabel !== undefined
						? { _aggregateConnectionLabel: effectiveLabel }
						: {}),
					...(effectiveConnectionInstanceId
						? {
								_aggregateConnectionInstanceId: effectiveConnectionInstanceId,
								_aggregateAccountSelectable:
									!entry.connectionInstanceId ||
									entry.inheritedAccountDefault === true,
							}
						: {}),
					...(forwardedQueryParams
						? { _forwardedQueryParams: forwardedQueryParams }
						: {}),
				},
			};
		});
		// A selected organization's unified gateway can own tools and also
		// aggregate source apps. Include both under its verified namespace.
		const nestedSurface =
			entry.organizationId && nestedEntries.length > 0
				? await loadNestedSurface()
				: null;

		return {
			tools: [...d1Tools, ...prefixPolicyPath(nestedSurface?.tools ?? [])],
			resources: [
				...appCatalogResources.map((resource) => ({
					...resource,
					connectionProviderId:
						effectiveConnectionProviderId ??
						resource.connectionProviderId ??
						null,
					connectionScope:
						effectiveConnectionScope ?? resource.connectionScope ?? null,
					connectionScopes:
						effectiveConnectionScopes ?? resource.connectionScopes ?? null,
				})),
				...(nestedSurface?.resources ?? []),
			],
			resourceTemplates: [
				...appCatalogResourceTemplates.map((template) => ({
					...template,
					connectionProviderId:
						effectiveConnectionProviderId ??
						template.connectionProviderId ??
						null,
					connectionScope:
						effectiveConnectionScope ?? template.connectionScope ?? null,
					connectionScopes:
						effectiveConnectionScopes ?? template.connectionScopes ?? null,
				})),
				...(nestedSurface?.resourceTemplates ?? []),
			],
			prompts: [
				...appCatalogPrompts.map((prompt) => ({
					...prompt,
					promptName: `${prefix}__${prompt.promptName}`,
					upstreamPromptName: prompt.promptName,
					connectionProviderId:
						effectiveConnectionProviderId ??
						prompt.connectionProviderId ??
						null,
					connectionScope:
						effectiveConnectionScope ?? prompt.connectionScope ?? null,
					connectionScopes:
						effectiveConnectionScopes ?? prompt.connectionScopes ?? null,
				})),
				...(nestedSurface?.prompts ?? []),
			],
			degraded: nestedSurface?.degraded,
			toolScopes: {
				...entryToolScopes,
				...nestedSurface?.toolScopes,
			},
			shardSource: nestedSurface ?? resolved,
		};
	}

	if (upstreamMcpUrl) {
		console.warn(
			`[aggregate] App ${entry.slug} has upstreamMcpUrl but no D1 app_tools; app-level upstream URL execution is disabled. Run catalog.sync_catalog_tools_to_app to sync tools.`,
		);
		return { tools: [], resources: [], resourceTemplates: [], prompts: [] };
	}

	// Nested-aggregate fallback: upstream has no tools and no upstreamMcpUrl,
	// but uses its own aggregateApps. Recurse, preserving this entry's prefix
	// (so all chained tools group under the top-level app's namespace) and
	// passing through the entry's connectionLabel (defaults to upstream's own
	// label if the entry didn't override). E.g. tedix-unified → cloudflare-tedix
	// (aggregateApps:[cloudflare]) → cloudflare D1 tools, prefixed cloudflare-tedix__*.
	if (nestedEntries.length > 0) {
		const nested = await loadNestedSurface();
		return {
			...nested,
			tools: prefixPolicyPath(nested.tools),
			toolScopes: { ...entryToolScopes, ...nested.toolScopes },
			shardSource: nested,
		};
	}

	return { tools: [], resources: [], resourceTemplates: [], prompts: [] };
}
