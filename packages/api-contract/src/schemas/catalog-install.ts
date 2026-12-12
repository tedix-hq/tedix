import * as z from "zod";

// ============================================================
// Install from Catalog
// ============================================================

export const InstallFromCatalogInputSchema = z.object({
	tenantMcpEndpoint: z.url().optional(),
	catalogAppId: z.string().uuid(),
	slug: z.string().min(1).max(100).optional(),
	name: z.string().min(1).max(200).optional(),
	description: z.string().max(1000).optional(),
	visibility: z.enum(["public", "private"]).default("private"),
	connectionProviderId: z
		.string()
		.optional()
		.describe("Descope outbound app ID for the installed proxy app"),
	connectionScope: z
		.enum(["tenant", "user", "hybrid"])
		.optional()
		.describe("Token scope for the installed proxy app"),
	connectionScopes: z.array(z.string()).optional(),
});
export type InstallFromCatalogInput = z.infer<
	typeof InstallFromCatalogInputSchema
>;

export const InstallFromCatalogOutputSchema = z.object({
	app: z.object({
		id: z.string().uuid(),
		organizationId: z.string().uuid(),
		name: z.string(),
		slug: z.string(),
		description: z.string().nullable(),
		logoUrl: z.string().nullable(),
		visibility: z.string().nullable(),
		discoveryStatus: z.string().nullable(),
		createdAt: z.string().nullable(),
		updatedAt: z.string().nullable(),
	}),
	catalogAppId: z.string(),
	catalogAppName: z.string(),
});
export type InstallFromCatalogOutput = z.infer<
	typeof InstallFromCatalogOutputSchema
>;

// ============================================================
// Tenant MCP App Install (catalog → org proxy → aggregator)
// ============================================================

export const TenantMcpInstallScopeSchema = z.enum([
	"mcp:tedis.read",
	"mcp:tedis.write",
	"mcp:tedis.admin",
	"mcp:apps.read",
	"mcp:apps.write",
	"mcp:apps.admin",
	"mcp:memory.read",
	"mcp:memory.write",
	"mcp:memory.admin",
	"mcp:skills.read",
	"mcp:skills.write",
	"mcp:skills.admin",
	"mcp:content.read",
	"mcp:content.write",
	"mcp:content.admin",
	"mcp:catalog.read",
	"mcp:catalog.write",
	"mcp:catalog.admin",
	"mcp:observe.read",
	"mcp:observe.write",
	"mcp:observe.admin",
	"mcp:messaging.read",
	"mcp:messaging.write",
	"mcp:messaging.admin",
	"mcp:settings.read",
	"mcp:settings.write",
	"mcp:settings.admin",
]);

export const InstallTenantMcpAppInputSchema = z
	.object({
		tenantMcpEndpoint: z.url().optional(),
		catalogAppId: z.string().uuid().optional(),
		catalogAppSlug: z.string().min(1).max(120).optional(),
		targetAggregatorSlug: z
			.string()
			.min(1)
			.max(100)
			.describe(
				"Caller-owned aggregator app to attach the installed proxy to.",
			),
		slug: z
			.string()
			.min(1)
			.max(100)
			.optional()
			.describe(
				"Optional proxy app slug. Defaults to {baseAppSlug}-{orgSlug}.",
			),
		name: z.string().min(1).max(200).optional(),
		description: z.string().max(1000).optional(),
		visibility: z.enum(["public", "private"]).default("private"),
		prefix: z
			.string()
			.min(1)
			.max(80)
			.regex(/^[a-z][a-z0-9_]*$/)
			.optional()
			.describe("Code Mode namespace prefix for the aggregator entry."),
		connectionProviderId: z
			.string()
			.min(1)
			.max(100)
			.optional()
			.describe(
				"Optional Descope outbound app ID to bind the tenant proxy namespace to.",
			),
		connectionScope: z
			.enum(["tenant", "user", "hybrid"])
			.optional()
			.describe(
				"Credential scope for the installed namespace. Defaults to tenant when a connection provider is configured.",
			),
		connectionScopes: z
			.array(z.string().min(1))
			.optional()
			.describe(
				"Optional provider scopes required by the installed namespace.",
			),
		organizationQueryParam: z
			.string()
			.min(1)
			.max(64)
			.regex(/^[A-Za-z][A-Za-z0-9_.-]*$/)
			.optional()
			.describe(
				"Optional upstream query-parameter name whose value is always derived from the caller organization slug. Use for prepared multitenant apps that require an org selector; callers cannot supply another tenant's value.",
			),
		toolScopes: z
			.array(TenantMcpInstallScopeSchema)
			.min(1)
			.default(["mcp:content.write"])
			.describe(
				"Scopes required to use the installed namespace from the aggregator. platform:admin is intentionally excluded.",
			),
		dryRun: z.boolean().default(true),
	})
	.refine(
		(value) => Boolean(value.catalogAppId) !== Boolean(value.catalogAppSlug),
		{
			message: "Provide exactly one of catalogAppId or catalogAppSlug",
			path: ["catalogAppId"],
		},
	);
export type InstallTenantMcpAppInput = z.infer<
	typeof InstallTenantMcpAppInputSchema
>;

export const InstallTenantMcpAppOutputSchema = z.object({
	dryRun: z.boolean(),
	created: z.boolean(),
	attached: z.boolean(),
	/**
	 * True when the app is bound to a tenant/hybrid-scoped OAuth provider that has
	 * no tenant credential yet — a human must complete a one-time consent before
	 * the app's tools work. An operator should surface `connectUrl` to a human.
	 */
	requiresConnection: z.boolean().optional(),
	/**
	 * Deep-link to the connections page's Connect button, pre-selecting the
	 * provider. Behaves exactly like clicking Connect (tenant-scoped grant). Null
	 * when no connection is required. Prefer this over any pre-minted authorize
	 * URL, which lands a user-scoped grant.
	 */
	connectUrl: z.string().nullable().optional(),
	/** Human-readable next-step message when requiresConnection is true. */
	connectionMessage: z.string().nullable().optional(),
	proxyApp: z.object({
		id: z.string().uuid().nullable(),
		organizationId: z.string().uuid(),
		name: z.string(),
		slug: z.string(),
		visibility: z.string().nullable(),
		sourceAppId: z.string().uuid(),
		catalogAppId: z.string().uuid(),
	}),
	targetAggregator: z.object({
		id: z.string().uuid(),
		slug: z.string(),
		organizationId: z.string().uuid(),
	}),
	baseApp: z.object({
		id: z.string().uuid(),
		slug: z.string(),
		name: z.string(),
	}),
	catalogApp: z.object({
		id: z.string().uuid(),
		slug: z.string(),
		name: z.string(),
	}),
	aggregateEntry: z.object({
		slug: z.string(),
		appId: z.string().uuid().optional(),
		prefix: z.string().optional(),
		connectionProviderId: z.string().optional(),
		connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
		connectionScopes: z.array(z.string()).optional(),
		forwardedQueryParams: z.record(z.string(), z.string()).optional(),
	}),
	toolScopes: z.array(TenantMcpInstallScopeSchema),
	summary: z.string(),
});
export type InstallTenantMcpAppOutput = z.infer<
	typeof InstallTenantMcpAppOutputSchema
>;

/**
 * Chat-friendly batch install. Queries are resolved against the canonical
 * catalog at execution time so operators may use product names (for example,
 * "Outlook") instead of having to know Tedix catalog slugs.
 */
export const InstallTenantMcpAppsInputSchema = z.object({
	catalogAppQueries: z
		.array(z.string().trim().min(1).max(120))
		.min(1)
		.max(10)
		.describe("Catalog app names or slugs to resolve and install."),
	targetAggregatorSlug: z
		.string()
		.min(1)
		.max(100)
		.describe("Caller-owned aggregator app to attach installed proxies to."),
	dryRun: z.boolean().default(false),
});
export type InstallTenantMcpAppsInput = z.infer<
	typeof InstallTenantMcpAppsInputSchema
>;

export const TenantMcpBatchInstallResultSchema = z.object({
	query: z.string(),
	status: z.enum(["installed", "would_install", "blocked", "not_found"]),
	catalogAppId: z.string().uuid().nullable(),
	catalogAppSlug: z.string().nullable(),
	catalogAppName: z.string().nullable(),
	proxySlug: z.string().nullable(),
	requiresConnection: z.boolean(),
	connectUrl: z.string().nullable(),
	reason: z.string().nullable(),
});

export const InstallTenantMcpAppsOutputSchema = z.object({
	dryRun: z.boolean(),
	installedCount: z.number().int().nonnegative(),
	blockedCount: z.number().int().nonnegative(),
	results: z.array(TenantMcpBatchInstallResultSchema),
	summary: z.string(),
});
export type InstallTenantMcpAppsOutput = z.infer<
	typeof InstallTenantMcpAppsOutputSchema
>;

export const UninstallTenantMcpAppInputSchema = z
	.object({
		targetAggregatorSlug: z
			.string()
			.min(1)
			.max(100)
			.describe("Caller-owned aggregator app to detach the namespace from."),
		slug: z
			.string()
			.min(1)
			.max(100)
			.regex(/^[a-z0-9][a-z0-9-]*$/)
			.optional()
			.describe("Proxy app slug to detach from the aggregator."),
		prefix: z
			.string()
			.min(1)
			.max(80)
			.regex(/^[a-z][a-z0-9_]*$/)
			.optional()
			.describe("Optional Code Mode namespace prefix to detach."),
		removeToolScopes: z
			.boolean()
			.default(true)
			.describe(
				"Remove the detached namespace's tool-scope entries from the aggregator.",
			),
		dryRun: z.boolean().default(true),
	})
	.refine((value) => Boolean(value.slug) || Boolean(value.prefix), {
		message: "Provide slug or prefix",
		path: ["slug"],
	});
export type UninstallTenantMcpAppInput = z.infer<
	typeof UninstallTenantMcpAppInputSchema
>;

const TenantMcpAggregateEntrySchema = z.object({
	slug: z.string(),
	appId: z.string().uuid().optional(),
	prefix: z.string().optional(),
	toolIds: z.array(z.string()).optional(),
	endpointPrefixes: z.array(z.string()).optional(),
	connectionLabel: z.string().optional(),
	connectionProviderId: z.string().optional(),
	connectionInstanceId: z.string().uuid().optional(),
	connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
	connectionScopes: z.array(z.string()).optional(),
});

export const UninstallTenantMcpAppOutputSchema = z.object({
	dryRun: z.boolean(),
	detached: z.boolean(),
	targetAggregator: z.object({
		id: z.string().uuid(),
		slug: z.string(),
		organizationId: z.string().uuid(),
	}),
	aggregateEntry: TenantMcpAggregateEntrySchema.nullable(),
	removedToolScopeKeys: z.array(z.string()),
	remainingAggregateApps: z.array(TenantMcpAggregateEntrySchema),
	summary: z.string(),
});
export type UninstallTenantMcpAppOutput = z.infer<
	typeof UninstallTenantMcpAppOutputSchema
>;

// ============================================================
// Drift Reports
// ============================================================

export const DriftReportSchema = z.object({
	id: z.string(),
	catalogAppId: z.string(),
	catalogAppName: z.string(),
	addedTools: z.number(),
	removedTools: z.number(),
	changedTools: z.number(),
	summary: z.string(),
	checkedAt: z.string(),
	resolvedAt: z.string().nullable(),
});
export type DriftReport = z.infer<typeof DriftReportSchema>;

export const GetDriftReportsInputSchema = z.object({
	catalogAppId: z.string().uuid().optional(),
});
export type GetDriftReportsInput = z.infer<typeof GetDriftReportsInputSchema>;

export const GetDriftReportsOutputSchema = z.object({
	reports: z.array(DriftReportSchema),
});
export type GetDriftReportsOutput = z.infer<typeof GetDriftReportsOutputSchema>;
