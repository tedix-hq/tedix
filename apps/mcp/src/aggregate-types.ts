import type { TenantMcpBinding } from "@tedix/api-contract/schemas/tenant-mcp-binding";

export type InternalAppTool = import("./mcp/server-context").AppTool;
type InternalCatalogMcpResource =
	import("./mcp/server-context").CatalogMcpResource;
type InternalCatalogMcpResourceTemplate =
	import("./mcp/server-context").CatalogMcpResourceTemplate;
type InternalCatalogMcpPrompt = import("./mcp/server-context").CatalogMcpPrompt;

export type AggregateAppEntry = {
	slug: string;
	/** Background discovery indexes never read source schemas. */
	projection?: "contract";
	/**
	 * Stable app id this entry links to; preferred over slug. Slug remains for
	 * display and as a fallback for entries written before ids were stored.
	 */
	appId?: string;
	/**
	 * Organization of the app whose `aggregateApps` holds this entry. Never read
	 * from stored metadata: the gateway stamps it from the resolved host app so
	 * apps/api can apply the aggregate ownership rule to an id-linked entry.
	 */
	hostOrganizationId?: string;
	/** Slug of that organization; stamped with it, never read from metadata. */
	hostOrganizationSlug?: string;
	tenantMcpBinding?: TenantMcpBinding;
	connectionInstanceId?: string;
	/** Runtime provenance for a saved app default inherited by this mount. */
	inheritedAccountDefault?: boolean;
	/** Present only on a server-verified multi-organization selection. */
	organizationId?: string;
	/** The selected organization's own gateway, mounted by a Connect selection. */
	organizationMount?: boolean;
	connectionLabel?: string;
	/**
	 * CMS site of the authoring app this entry was reached through. Runtime
	 * only: the gateway takes it from the resolved app, never from stored metadata.
	 */
	cmsSite?: string;
	/** Runtime-only routing default; discarded at a provider-bound child. */
	inheritedRoutingLabel?: string;
	connectionProviderId?: string;
	connectionScope?: "tenant" | "user" | "hybrid";
	connectionScopes?: string[];
	prefix?: string;
	endpointPrefixes?: string[];
	toolIds?: string[];
	/**
	 * Mount only the source's read tools.
	 *
	 * A rule rather than a list: an enumerated `toolIds` snapshot has to be
	 * recomputed whenever the source changes, and a snapshot that nobody
	 * refreshes silently withholds every tool added after it was taken.
	 */
	readOnly?: boolean;
	/** The admin app inside a tenant gateway: its platform tools stay unmounted. */
	tenantMount?: boolean;
	forwardedQueryParams?: Record<string, string>;
};

export type AggregateSourceRef = Pick<
	AggregateAppEntry,
	"slug" | "appId" | "hostOrganizationId"
>;

export type InternalToolSelection = Pick<
	AggregateAppEntry,
	"endpointPrefixes" | "toolIds" | "projection"
>;

export interface InternalResolveResult {
	tools: InternalAppTool[];
	/** Source app opted into provider-owned host delegation (embedded widget only). */
	embeddedHostDelegation?: true;
	tenantMcpBinding?: TenantMcpBinding;
	connectionInstanceId?: string;
	appId: string | null;
	/** The resolved app's current slug (an id-linked entry may store an old one). */
	appSlug?: string | null;
	/** The resolved app's organization; hosts the nested `aggregateApps` entries. */
	organizationId?: string | null;
	/** Slug of the CMS site this app authors (`cms_sites.authoring_app_id`). */
	cmsSite?: string | null;
	/** Slug of the resolved app's organization, set when it mounts other apps. */
	organizationSlug?: string | null;
	upstreamMcpUrl: string | null;
	connectionLabel: string | null;
	connectionProviderId: string | null;
	connectionScope: "tenant" | "user" | "hybrid" | null;
	connectionScopes: string[] | null;
	catalogResources: InternalCatalogMcpResource[];
	catalogResourceTemplates: InternalCatalogMcpResourceTemplate[];
	catalogPrompts: InternalCatalogMcpPrompt[];
	/** Query params to append when a forked upstream tool row calls its upstream. */
	forwardedQueryParams: Record<string, string> | null;
	/** Nested aggregate refs from `mcpConfig.aggregateApps`. Used by aggregateAndPrefixTools
	 *  to recurse through D1-backed app bundles. */
	aggregateApps: Array<{
		slug: string;
		appId?: string;
		connectionInstanceId?: string;
		endpointPrefixes?: string[];
		toolIds?: string[];
		readOnly?: boolean;
		connectionLabel?: string;
		connectionProviderId?: string;
		connectionScope?: "tenant" | "user" | "hybrid";
		connectionScopes?: string[];
		prefix?: string;
		forwardedQueryParams?: Record<string, string>;
	}> | null;
	resolutionFailed?: boolean;
	/** The app's own `mcpConfig.toolScopes`, unvalidated. */
	toolScopes?: unknown;
}

export interface AggregatedMcpSurface {
	tools: InternalAppTool[];
	resources: InternalCatalogMcpResource[];
	resourceTemplates: InternalCatalogMcpResourceTemplate[];
	prompts: InternalCatalogMcpPrompt[];
	degraded?: boolean;
	/** Connect organization-mount scopes, keyed by the namespaces Connect serves. */
	toolScopes?: Record<string, string[]>;
}
