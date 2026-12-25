import { withAggregateConnectionProvider } from "./aggregate-host-defaults";
import type {
	AggregateAppEntry,
	InternalAppTool,
	InternalResolveResult,
} from "./aggregate-types";
import { resolveServiceBinding } from "./mcp/service-binding";

export function prefixAggregateTools({
	entry,
	resolved,
	env,
	mountable,
	prefix,
	sourceSlug,
	routingLabel,
	capturePolicyMountPath,
}: {
	entry: AggregateAppEntry;
	resolved: InternalResolveResult;
	env: CloudflareEnv;
	mountable: InternalAppTool[];
	prefix: string;
	sourceSlug: string;
	routingLabel: string | undefined;
	capturePolicyMountPath: boolean;
}) {
	const {
		appId: sourceAppId,
		organizationId: sourceOrganizationId,
		embeddedHostDelegation: sourceEmbeddedHostDelegation,
		cmsSite: appCmsSite,
		connectionLabel: appConnectionLabel,
		connectionProviderId: appConnectionProviderId,
		connectionInstanceId: appConnectionInstanceId,
		connectionScope: appConnectionScope,
		connectionScopes: appConnectionScopes,
		forwardedQueryParams: appForwardedQueryParams,
	} = resolved;
	const gatewayIndex = entry.projection === "contract" && !entry.organizationId;
	const forwardedQueryParams =
		entry.forwardedQueryParams ?? appForwardedQueryParams ?? undefined;
	const effectiveLabel =
		entry.connectionLabel ?? routingLabel ?? appConnectionLabel ?? undefined;
	const cmsSite = appCmsSite ?? entry.cmsSite;
	// The shared docs app serves every tenant: a mount reads the docs of the
	// organization whose app mounts it, unless the mount names one with `org`.
	const docsSite = forwardedQueryParams?.org
		? undefined
		: entry.hostOrganizationSlug;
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
	const tools = mountable.map((tool): InternalAppTool => {
		const existingConfig =
			typeof tool.config === "object" && tool.config !== null
				? (tool.config as Record<string, unknown>)
				: {};
		let aggregateConfig = withAggregateConnectionProvider(existingConfig, {
			connectionProviderId: effectiveConnectionProviderId,
			connectionScope: effectiveConnectionScope,
			connectionScopes: effectiveConnectionScopes,
		});
		const { mcpServerUrl } = existingConfig;
		const toolSite =
			docsSite &&
			env.DOCS &&
			typeof mcpServerUrl === "string" &&
			resolveServiceBinding(mcpServerUrl, env) === env.DOCS
				? docsSite
				: cmsSite;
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
				...(toolSite ? { _aggregateCmsSite: toolSite } : {}),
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
	return {
		tools,
		connection: {
			effectiveConnectionProviderId,
			effectiveConnectionScope,
			effectiveConnectionScopes,
		},
	};
}

export function prefixAggregateCatalog(
	{
		catalogResources: appCatalogResources,
		catalogResourceTemplates: appCatalogResourceTemplates,
		catalogPrompts: appCatalogPrompts,
	}: InternalResolveResult,
	prefix: string,
	{
		effectiveConnectionProviderId,
		effectiveConnectionScope,
		effectiveConnectionScopes,
	}: {
		effectiveConnectionProviderId: AggregateAppEntry["connectionProviderId"];
		effectiveConnectionScope: AggregateAppEntry["connectionScope"];
		effectiveConnectionScopes: AggregateAppEntry["connectionScopes"];
	},
) {
	return {
		resources: appCatalogResources.map((resource) => ({
			...resource,
			connectionProviderId:
				effectiveConnectionProviderId ?? resource.connectionProviderId ?? null,
			connectionScope:
				effectiveConnectionScope ?? resource.connectionScope ?? null,
			connectionScopes:
				effectiveConnectionScopes ?? resource.connectionScopes ?? null,
		})),
		resourceTemplates: appCatalogResourceTemplates.map((template) => ({
			...template,
			connectionProviderId:
				effectiveConnectionProviderId ?? template.connectionProviderId ?? null,
			connectionScope:
				effectiveConnectionScope ?? template.connectionScope ?? null,
			connectionScopes:
				effectiveConnectionScopes ?? template.connectionScopes ?? null,
		})),
		prompts: appCatalogPrompts.map((prompt) => ({
			...prompt,
			promptName: `${prefix}__${prompt.promptName}`,
			upstreamPromptName: prompt.promptName,
			connectionProviderId:
				effectiveConnectionProviderId ?? prompt.connectionProviderId ?? null,
			connectionScope:
				effectiveConnectionScope ?? prompt.connectionScope ?? null,
			connectionScopes:
				effectiveConnectionScopes ?? prompt.connectionScopes ?? null,
		})),
	};
}
