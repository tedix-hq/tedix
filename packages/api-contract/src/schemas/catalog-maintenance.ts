import { JsonValueSchema } from "./common";
import { ConnectionCredentialProfileSchema } from "./connections";
import { OpenApiWidgetDefaultsSchema } from "./openapi-sync";
import {
	TOOL_EXECUTION_TASK_SUPPORT_VALUES,
	TOOL_SCHEMA_SOURCE_VALUES,
	ToolIconSchema,
	ToolInputJsonSchemaSchema,
	ToolJsonSchemaSchema,
} from "./tools";
import { ToolAnnotationsSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	CatalogStoreListingSchema,
	CatalogToolSourceSchema,
	CategorySchema,
	ConnectorTypeSchema,
	DeveloperTypeSchema,
	SourceSchema,
} from "@tedix/api-contract/schemas/catalog";
import {
	CatalogAppDetailSchema,
	CatalogInstallabilitySchema,
} from "@tedix/api-contract/schemas/catalog-apps";
import {
	InstallTenantMcpAppOutputSchema,
	TenantMcpInstallScopeSchema,
} from "@tedix/api-contract/schemas/catalog-install";
import * as z from "zod";

// ============================================================
// Catalog Tool Provenance Maintenance
// ============================================================

export const BackfillCatalogToolProvenanceInputSchema = z.object({
	catalogAppId: z
		.string()
		.uuid()
		.optional()
		.describe("Optional catalog app UUID to backfill a single snapshot."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(10_000)
		.default(500)
		.describe("Maximum missing snapshot rows to process in this run."),
	dryRun: z
		.boolean()
		.default(true)
		.describe("Preview without writing when true."),
});
export type BackfillCatalogToolProvenanceInput = z.infer<
	typeof BackfillCatalogToolProvenanceInputSchema
>;

export const BackfillCatalogToolProvenanceItemSchema = z.object({
	catalogAppId: z.string().uuid(),
	catalogAppName: z.string(),
	toolName: z.string(),
	schemaSource: z.enum(TOOL_SCHEMA_SOURCE_VALUES),
	schemaSourceRef: z.string(),
	schemaSourceHash: z.string(),
	sourceCopiedFromAppTool: z.boolean(),
	action: z.enum(["would_update", "updated"]),
});

export const BackfillCatalogToolProvenanceOutputSchema = z.object({
	dryRun: z.boolean(),
	catalogAppId: z.string().uuid().nullable(),
	totalMissing: z.number().int(),
	planned: z.number().int(),
	updated: z.number().int(),
	remaining: z.number().int(),
	items: z.array(BackfillCatalogToolProvenanceItemSchema),
	summary: z.string(),
});
export type BackfillCatalogToolProvenanceOutput = z.infer<
	typeof BackfillCatalogToolProvenanceOutputSchema
>;

// ============================================================
// Catalog Integrity
// ============================================================

export const CheckCatalogIntegrityInputSchema = z.object({
	catalogAppId: z
		.string()
		.uuid()
		.optional()
		.describe("Optional catalog app UUID to check one catalog entry."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(10_000)
		.default(1000)
		.describe("Maximum enabled catalog apps to check."),
	apply: z
		.boolean()
		.default(false)
		.describe(
			"Apply safe repairs: provenance backfill and parent mcpToolCount reconciliation.",
		),
	staleLastSeenDays: z
		.number()
		.int()
		.min(1)
		.max(365)
		.default(14)
		.describe(
			"Read-only quality threshold for active snapshot rows whose lastSeenAt is stale.",
		),
});
export type CheckCatalogIntegrityInput = z.infer<
	typeof CheckCatalogIntegrityInputSchema
>;

export const CatalogIntegrityIssueSchema = z.object({
	catalogAppId: z.string().uuid(),
	catalogAppName: z.string(),
	catalogAppSlug: z.string().nullable(),
	toolSource: CatalogToolSourceSchema,
	code: z.enum([
		"missing_base_app",
		"missing_mcp_endpoint",
		"empty_tool_snapshot",
		"tool_count_mismatch",
		"missing_schema_provenance",
		"missing_output_schema",
		"missing_annotations",
		"unresolved_drift",
		"brokered_service_connector",
	]),
	severity: z.enum(["error", "warning"]),
	count: z.number().int(),
	summary: z.string(),
	repairAction: z.enum([
		"backfill_provenance",
		"update_tool_count",
		"reconcile_app",
		"none",
	]),
});
export type CatalogIntegrityIssue = z.infer<typeof CatalogIntegrityIssueSchema>;

export const CatalogQualityIssueSchema = z.object({
	code: z.enum([
		"missing_name",
		"missing_slug",
		"missing_logo",
		"missing_description",
		"weak_description",
		"asset_backfill_candidate",
		"missing_source_id",
		"tenant_proxy_or_internal_leakage",
		"duplicateish_slug",
		"stale_last_seen",
	]),
	severity: z.enum(["error", "warning"]),
	count: z.number().int(),
	summary: z.string(),
	catalogAppId: z.string().uuid().nullable(),
	catalogAppName: z.string().nullable(),
	catalogAppSlug: z.string().nullable(),
	details: z.record(z.string(), JsonValueSchema).optional(),
});
export type CatalogQualityIssue = z.infer<typeof CatalogQualityIssueSchema>;

export const CatalogQualityReportSchema = z.object({
	checkedAt: z.string(),
	catalogAppId: z.string().uuid().nullable(),
	staleLastSeenDays: z.number().int(),
	issueCount: z.number().int(),
	errorCount: z.number().int(),
	warningCount: z.number().int(),
	issues: z.array(CatalogQualityIssueSchema),
	summary: z.string(),
});
export type CatalogQualityReport = z.infer<typeof CatalogQualityReportSchema>;

/**
 * One tool whose write capability nobody has declared.
 *
 * `app_tools.write_capability` is NULL for these, which every gate treats as
 * write-capable (fail closed). The listing exists so the set is a shrinking
 * backlog rather than a permanent silent default.
 */
export const UnclassifiedWriteCapabilityItemSchema = z.object({
	appId: z.string(),
	appSlug: z
		.string()
		.nullable()
		.describe(
			"Null when the owning app row has no slug — a data-quality gap, not a lifecycle state; appId always identifies the app.",
		),
	appName: z.string(),
	toolRowId: z.string(),
	toolId: z.string(),
	toolTypeId: z.string().min(1),
	schemaSource: z
		.string()
		.nullable()
		.describe(
			"Null for hand-seeded rows that came through neither catalog sync nor the oRPC projection — precisely the rows most likely to be unclassified.",
		),
	enabled: z.boolean(),
	reason: z.enum([
		// Upstream never sent annotations — needs an explicit declaration.
		"no_annotations",
		// Annotations exist but say nothing about mutation.
		"inconclusive_annotations",
		// Annotations DO say — re-syncing the app populates the column.
		"stale_sync",
	]),
	derivable: z
		.enum(["read", "write", "destructive"])
		.nullable()
		.describe(
			"What a re-sync would derive from the row's existing annotations, or null when the annotations state nothing and only an explicit declaration can classify the tool.",
		),
});
export type UnclassifiedWriteCapabilityItem = z.infer<
	typeof UnclassifiedWriteCapabilityItemSchema
>;

export const WriteCapabilityReportSchema = z.object({
	checkedAt: z.string(),
	totalTools: z.number().int(),
	totalApps: z.number().int(),
	listed: z.number().int(),
	truncated: z.boolean(),
	items: z.array(UnclassifiedWriteCapabilityItemSchema),
	summary: z.string(),
});
export type WriteCapabilityReport = z.infer<typeof WriteCapabilityReportSchema>;

export const CheckCatalogIntegrityOutputSchema = z.object({
	apply: z.boolean(),
	catalogAppId: z.string().uuid().nullable(),
	checkedApps: z.number().int(),
	issueCount: z.number().int(),
	errorCount: z.number().int(),
	warningCount: z.number().int(),
	repaired: z.object({
		provenanceRows: z.number().int(),
		toolCounts: z.number().int(),
	}),
	issues: z.array(CatalogIntegrityIssueSchema),
	qualityReport: CatalogQualityReportSchema.optional(),
	writeCapabilityReport: WriteCapabilityReportSchema.optional().describe(
		"Absent on responses produced before this report existed; a fresh integrity run always includes it.",
	),
	summary: z.string(),
});
export type CheckCatalogIntegrityOutput = z.infer<
	typeof CheckCatalogIntegrityOutputSchema
>;

// ============================================================
// Tool Propagation (base app → explicit custom forks)
// ============================================================

export const PropagateToolsInputSchema = z.object({
	sourceAppId: z.string().uuid().describe("Base app to propagate FROM"),
	appIds: z
		.array(z.string().uuid())
		.min(1)
		.describe("Explicit custom-fork apps to propagate TO"),
	applyTypes: z
		.array(
			z.enum([
				"schema_changed",
				"description_changed",
				"metadata_changed",
				"new_tool",
				"removed_tool",
			]),
		)
		.optional(),
	preserveFields: z
		.array(z.string())
		.optional()
		.describe("Config fields to preserve on target (e.g., 'auth.scopes')"),
	dryRun: z.boolean().default(true),
});
export type PropagateToolsInput = z.infer<typeof PropagateToolsInputSchema>;

export const PropagateToolsResultItemSchema = z.object({
	targetAppId: z.string(),
	targetAppName: z.string(),
	toolName: z.string(),
	action: z.enum([
		"created",
		"updated_schema",
		"updated_description",
		"updated_metadata",
		"skipped",
		"would_create",
		"would_update",
	]),
	reason: z.string().optional(),
});

export const PropagateToolsOutputSchema = z.object({
	sourceAppId: z.string(),
	sourceAppName: z.string(),
	dryRun: z.boolean(),
	results: z.array(PropagateToolsResultItemSchema),
	summary: z.string(),
});
export type PropagateToolsOutput = z.infer<typeof PropagateToolsOutputSchema>;

// ============================================================
// Sync Catalog Tools To App (catalog → app tool rows)
// ============================================================

export const SyncCatalogToolsToAppInputSchema = z.object({
	catalogAppId: z.string().uuid().describe("Catalog app to read tools FROM"),
	appId: z
		.string()
		.uuid()
		.describe("App to write tool rows TO; proxy apps are rejected"),
	mcpServerUrl: z
		.string()
		.url()
		.describe(
			"MCP server URL for tool execution (for example, https://mcp.example.com/mcp)",
		),
	connectionProviderId: z
		.string()
		.optional()
		.describe("Descope outbound app ID for auth (for example, 'example-app')"),
	connectionScope: z
		.enum(["tenant", "user", "hybrid"])
		.optional()
		.describe("Token scope for auth"),
	connectionScopes: z.array(z.string()).optional(),
	dryRun: z.boolean().default(true),
});
export type SyncCatalogToolsToAppInput = z.infer<
	typeof SyncCatalogToolsToAppInputSchema
>;

export const SyncCatalogToolsToAppResultItemSchema = z.object({
	toolName: z.string(),
	action: z.enum([
		"created",
		"updated",
		"disabled",
		"skipped",
		"would_create",
		"would_update",
		"would_disable",
	]),
	reason: z.string().optional(),
});

export const SyncCatalogToolsToAppOutputSchema = z.object({
	catalogAppId: z.string(),
	catalogAppName: z.string(),
	appId: z.string(),
	appName: z.string(),
	mcpServerUrl: z.string(),
	dryRun: z.boolean(),
	results: z.array(SyncCatalogToolsToAppResultItemSchema),
	summary: z.string(),
});
export type SyncCatalogToolsToAppOutput = z.infer<
	typeof SyncCatalogToolsToAppOutputSchema
>;

// ============================================================
// OpenAPI Import (catalog-owned REST tool projection)
// ============================================================

export const OpenApiImportInputSchema = z.object({
	appId: z.string().uuid().describe("Target app UUID."),
	specUrl: z
		.string()
		.url()
		.optional()
		.describe("OpenAPI JSON URL to fetch. Either specUrl or spec must be set."),
	supplementalSpecUrls: z
		.array(z.string().url())
		.max(4)
		.optional()
		.describe(
			"Optional additional OpenAPI documents merged with specUrl. Use for providers that publish one bounded specification per service or action group.",
		),
	spec: JsonValueSchema.optional().describe(
		"Inline OpenAPI JSON object. Either specUrl or spec must be set.",
	),
	baseUrl: z
		.string()
		.url()
		.optional()
		.describe(
			"External API base URL used by generated tools. Required unless stored in metadata.mcpConfig.openApiSync.",
		),
	namespace: z
		.string()
		.min(1)
		.optional()
		.describe("Code Mode namespace stored in config._aggregateNamespace."),
	connectionProviderId: z
		.string()
		.min(1)
		.optional()
		.describe("Descope Token Vault provider ID for generated tool auth."),
	connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
	authScopes: z
		.array(z.string())
		.optional()
		.describe(
			"Required Descope Token Vault scopes for generated external tools. OAuth providers such as Gmail, Google Calendar, or Google Drive use these to request a token with the exact API scopes the tool needs.",
		),
	authHeader: z
		.string()
		.min(1)
		.optional()
		.describe("Credential header name for generated external tools."),
	authTemplate: z
		.string()
		.min(1)
		.optional()
		.describe("Credential header template. Use {token} as the placeholder."),
	authEncoding: z
		.enum(["base64"])
		.optional()
		.describe(
			"Optional credential transform before inserting into authTemplate.",
		),
	staticHeaders: z
		.record(z.string(), z.string())
		.optional()
		.describe("Static headers merged into every generated external request."),
	includeOperationIds: z
		.array(z.string().min(1))
		.nullish()
		.describe(
			"Optional operationId allowlist. Omit to keep the stored allowlist; pass null to clear it so every operation in the spec is imported, including ones added later.",
		),
	includePathPrefixes: z
		.array(z.string().min(1))
		.nullish()
		.describe(
			"Optional OpenAPI path prefix allowlist. Use this to import only a source-owned surface such as /v1/mgmt. Omit to keep the stored allowlist; pass null to clear it.",
		),
	excludePathPrefixes: z
		.array(z.string().min(1))
		.optional()
		.describe(
			"Optional OpenAPI path prefix denylist applied after include filters.",
		),
	stripPathPrefixes: z
		.array(z.string().min(1))
		.optional()
		.describe(
			"Optional OpenAPI path prefixes to remove from generated external endpoints after filtering.",
		),
	pathReplacements: z
		.record(z.string().min(1), z.string().min(1))
		.optional()
		.describe(
			"Optional exact source-path replacements for provider aliases that cannot be represented by prefix stripping.",
		),
	widgetDefaults: OpenApiWidgetDefaultsSchema.optional().describe(
		"Generic json-render widget defaults for generated REST tools. Keeps app/tool UI config in catalog sync data instead of apps/mcp-ui code.",
	),
	widgetOverrides: z
		.record(z.string(), OpenApiWidgetDefaultsSchema)
		.optional()
		.describe(
			"Per-tool json-render widget overrides keyed by generated tool id or OpenAPI operationId.",
		),
	replaceExisting: z
		.boolean()
		.optional()
		.describe(
			"Delete existing external tools on the target app that are not generated by this import. Defaults to true.",
		),
	dryRun: z.boolean().optional(),
	limit: z.number().int().positive().max(1000).optional(),
});

export const OpenApiImportStatusSchema = z.enum([
	"inSync",
	"wouldCreate",
	"created",
	"wouldUpdate",
	"updated",
	"wouldDelete",
	"deleted",
	"skipped",
	"failed",
]);

export const OpenApiImportItemSchema = z.object({
	toolId: z.string(),
	operationId: z.string().nullable(),
	method: z.string(),
	path: z.string(),
	status: OpenApiImportStatusSchema,
	message: z.string().optional(),
});

export const OpenApiImportResultSchema = z.object({
	appId: z.string(),
	dryRun: z.boolean(),
	totalOperations: z.number().int(),
	planned: z.number().int(),
	created: z.number().int(),
	updated: z.number().int(),
	inSync: z.number().int(),
	deleted: z.number().int(),
	skipped: z.number().int(),
	failed: z.number().int(),
	items: z.array(OpenApiImportItemSchema),
	profileReconciliations: z
		.array(
			z.object({
				installationId: z.string(),
				fromRevision: z.number().int(),
				toRevision: z
					.number()
					.int()
					.nullable()
					.describe(
						"Revision published by the reconcile, equal to fromRevision when nothing was stale. Null when no revision was written because a route would have been emptied, another publish won the compare-and-swap, or the write failed; the profile is then left at fromRevision.",
					),
				removedCallables: z.array(z.string()),
				status: z.enum([
					"unchanged",
					"reconciled",
					"route_would_empty",
					"conflict",
					"failed",
				]),
				message: z
					.string()
					.optional()
					.describe(
						"Why this installation was not reconciled. Absent when the status needs no explanation, which is every reconciled or unchanged profile.",
					),
			}),
		)
		.optional()
		.describe(
			"Published WebMCP profiles reconciled because this import removed a tool they admitted. Present only when the import deleted tools.",
		),
});

export const OpenApiImportWorkflowOutputSchema = z.object({
	appId: z.string().uuid(),
	workflowId: z.string(),
	status: z.enum(["queued", "running"]),
	message: z.string(),
});

export type OpenApiImportInput = z.infer<typeof OpenApiImportInputSchema>;
export type OpenApiImportResult = z.infer<typeof OpenApiImportResultSchema>;
export type OpenApiImportWorkflowOutput = z.infer<
	typeof OpenApiImportWorkflowOutputSchema
>;

// ============================================================
// Tenant OpenAPI MCP App Creation
// ============================================================

const TenantMcpAppSlugSchema = z
	.string()
	.min(1)
	.max(100)
	.regex(/^[a-z0-9][a-z0-9-]*$/)
	.describe("DNS-safe app slug used for the tenant-owned base app.");

const TenantOpenApiConnectionProviderSchema = z.object({
	id: z
		.string()
		.min(1)
		.max(100)
		.regex(/^[a-z0-9][a-z0-9_-]*$/)
		.optional()
		.describe(
			"Optional stable Descope outbound app ID. Restricted to platform callers; tenant callers get an org-scoped generated ID.",
		),
	type: z.enum(["oauth", "api_key"]).default("api_key"),
	name: z.string().min(1).max(100).optional(),
	description: z.string().max(254).optional(),
	logo: z.string().url().optional(),
	clientId: z.string().optional(),
	clientSecret: z.string().optional(),
	authorizationUrl: z.string().url().optional(),
	authorizationUrlParams: z
		.array(z.object({ key: z.string(), value: z.string() }))
		.optional(),
	tokenUrl: z.string().url().optional(),
	tokenUrlParams: z
		.array(z.object({ key: z.string(), value: z.string() }))
		.optional(),
	revocationUrl: z.string().url().optional(),
	discoveryUrl: z.string().url().optional(),
	pkce: z.boolean().optional(),
	defaultScopes: z.array(z.string()).optional(),
	defaultRedirectUrl: z.string().url().optional(),
	callbackDomain: z.string().optional(),
	accessType: z.enum(["offline", "online"]).optional(),
	prompt: z
		.array(z.enum(["none", "login", "consent", "select_account"]))
		.optional(),
	useDcr: z.boolean().optional(),
	dcrUrl: z.string().url().optional(),
	credentialProfile: ConnectionCredentialProfileSchema.optional(),
});

export const CreateTenantOpenApiMcpAppInputSchema =
	OpenApiImportInputSchema.omit({
		appId: true,
		dryRun: true,
	})
		.extend({
			appSlug: TenantMcpAppSlugSchema,
			name: z.string().min(1).max(200),
			description: z.string().max(1000).optional(),
			catalogSlug: TenantMcpAppSlugSchema.optional().describe(
				"Optional catalog slug. Defaults to appSlug.",
			),
			targetAggregatorSlug: z
				.string()
				.min(1)
				.max(100)
				.describe(
					"Caller-owned aggregator app to attach the generated proxy to.",
				),
			proxySlug: TenantMcpAppSlugSchema.optional().describe(
				"Optional zero-tool proxy slug. Defaults to {appSlug}-{orgSlug}.",
			),
			prefix: z
				.string()
				.min(1)
				.max(80)
				.regex(/^[a-z][a-z0-9_]*$/)
				.optional()
				.describe("Code Mode namespace prefix for the aggregator entry."),
			visibility: z.enum(["public", "private"]).default("private"),
			toolScopes: z
				.array(TenantMcpInstallScopeSchema)
				.min(1)
				.default(["mcp:content.write"])
				.describe(
					"Scopes required to use the installed namespace from the aggregator. platform:admin is intentionally excluded.",
				),
			category: CategorySchema.optional(),
			developer: z.string().max(300).optional(),
			website: z.string().url().optional(),
			logoUrl: z.string().url().optional(),
			connectionProvider:
				TenantOpenApiConnectionProviderSchema.optional().describe(
					"Provision a dedicated Descope outbound app for this tenant-owned OpenAPI app. Mutually exclusive with connectionProviderId.",
				),
			catalogDiscoverable: z
				.boolean()
				.default(false)
				.describe(
					"Whether the tenant-authored catalog row should appear in public catalog discovery.",
				),
			specText: z
				.string()
				.optional()
				.describe(
					"Inline OpenAPI JSON or YAML text. Parsed into spec before queuing OpenApiSyncWorkflow.",
				),
			dryRun: z.boolean().default(true),
		})
		.refine(
			(value) =>
				Boolean(value.specUrl) ||
				Boolean(value.spec) ||
				Boolean(value.specText),
			{
				message: "Provide one of specUrl, spec, or specText",
				path: ["specUrl"],
			},
		)
		.refine(
			(value) => !(value.connectionProvider && value.connectionProviderId),
			{
				message:
					"Use connectionProvider to provision or connectionProviderId to reuse, not both",
				path: ["connectionProvider"],
			},
		);
export type CreateTenantOpenApiMcpAppInput = z.infer<
	typeof CreateTenantOpenApiMcpAppInputSchema
>;

const TenantOpenApiAppSummarySchema = z.object({
	id: z.string().uuid().nullable(),
	organizationId: z.string().uuid(),
	name: z.string(),
	slug: z.string(),
	catalogAppId: z.string().uuid().nullable(),
});

export const CreateTenantOpenApiMcpAppOutputSchema = z.object({
	dryRun: z.boolean(),
	created: z.object({
		catalogApp: z.boolean(),
		baseApp: z.boolean(),
		proxyApp: z.boolean(),
		connectionProvider: z.boolean(),
	}),
	connectionProvider: z
		.object({
			id: z.string().min(1),
			name: z.string(),
			type: z.enum(["oauth", "api_key"]),
			status: z.enum(["planned", "created", "updated", "existing"]),
		})
		.nullable(),
	catalogApp: z.object({
		id: z.string().uuid().nullable(),
		slug: z.string(),
		name: z.string(),
		source: SourceSchema,
		toolSource: CatalogToolSourceSchema,
		isDiscoverable: z.boolean(),
	}),
	baseApp: TenantOpenApiAppSummarySchema,
	proxyInstall: InstallTenantMcpAppOutputSchema,
	openApiPreview: OpenApiImportResultSchema.nullable(),
	openApiSync: z.object({
		appId: z.string().uuid().nullable(),
		workflowId: z.string().nullable(),
		status: z.enum(["queued", "running", "skipped"]),
		message: z.string(),
	}),
	summary: z.string(),
});
export type CreateTenantOpenApiMcpAppOutput = z.infer<
	typeof CreateTenantOpenApiMcpAppOutputSchema
>;

// ============================================================
// Catalog Reconciliation
// ============================================================

export const ReconcileCatalogAppInputSchema = z.object({
	reviewOnly: z
		.boolean()
		.optional()
		.describe(
			"Refresh the base app's pending tool-review card from stored tools only. Does not scan, import, change tool definitions, approve or reject tools, or propagate forks.",
		),
	catalogAppId: z.string().uuid().optional(),
	slug: z.string().min(1).optional(),
	organizationId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Owner org to use when creating a missing upstream-MCP base app.",
		),
	baseAppId: z
		.string()
		.uuid()
		.optional()
		.describe("Override base/custom app to reconcile."),
	mcpServerUrl: z
		.string()
		.url()
		.optional()
		.describe("Override upstream MCP URL for upstream_mcp catalog rows."),
	connectionProviderId: z.string().min(1).optional(),
	connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
	connectionScopes: z.array(z.string()).optional(),
	customForkAppIds: z
		.array(z.string().uuid())
		.default([])
		.describe("Explicit custom-fork app IDs to propagate copied rows to."),
	dryRun: z.boolean().default(true),
});
export type ReconcileCatalogAppInput = z.infer<
	typeof ReconcileCatalogAppInputSchema
>;

export const ReconcileCatalogAppStageSchema = z.object({
	stage: z.enum([
		"resolve",
		"upstream_scan",
		"openapi_import",
		"catalog_projection",
		"catalog_to_app",
		"custom_fork_propagation",
	]),
	status: z.enum([
		"skipped",
		"would_run",
		"completed",
		"completed_with_rejections",
		"failed",
	]),
	summary: z.string(),
	data: z.record(z.string(), z.string()).optional(),
});
export type ReconcileCatalogAppStage = z.infer<
	typeof ReconcileCatalogAppStageSchema
>;

export const ReconcileCatalogAppOutputSchema = z.object({
	catalogAppId: z.string().uuid(),
	catalogAppName: z.string(),
	catalogAppSlug: z.string(),
	toolSource: CatalogToolSourceSchema,
	dryRun: z.boolean(),
	baseApp: z
		.object({
			id: z.string().uuid(),
			slug: z.string(),
			name: z.string(),
		})
		.nullable(),
	stages: z.array(ReconcileCatalogAppStageSchema),
	summary: z.string(),
});
export type ReconcileCatalogAppOutput = z.infer<
	typeof ReconcileCatalogAppOutputSchema
>;

// ============================================================
// Create Base App From Catalog
// ============================================================

export const CreateBaseAppFromCatalogInputSchema = z.object({
	tenantMcpEndpointRequired: z.boolean().optional(),
	catalogAppId: z
		.string()
		.uuid()
		.describe("Catalog entry to create the base app from"),
	organizationId: z
		.string()
		.uuid()
		.describe("Org that will own the base app (typically platform org)"),
	slug: z
		.string()
		.min(1)
		.max(100)
		.optional()
		.describe("Override slug — defaults to catalogApp.slug"),
	name: z.string().min(1).max(200).optional(),
	connectionProviderId: z.string().optional(),
	connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
	connectionScopes: z.array(z.string()).optional(),
	adoptBaseAppId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Link this existing base app of organizationId when no base app is linked to the entry yet, instead of creating one. Refused for proxies, forks and apps that still serve another enabled, discoverable entry (merge that entry instead).",
		),
	dryRun: z.boolean().default(true),
});
export type CreateBaseAppFromCatalogInput = z.infer<
	typeof CreateBaseAppFromCatalogInputSchema
>;

export const CreateBaseAppFromCatalogOutputSchema = z.object({
	app: z.object({
		id: z.string().uuid(),
		slug: z.string(),
		name: z.string(),
		organizationId: z.string().uuid(),
	}),
	created: z
		.boolean()
		.describe(
			"true if the base app was newly created; false if it already existed",
		),
	adopted: z
		.boolean()
		.optional()
		.describe("true if an existing unlinked or adopted base app was linked"),
	previousCatalogAppId: z
		.string()
		.nullable()
		.optional()
		.describe("Catalog entry the adopted base app was linked to before"),
	sync: SyncCatalogToolsToAppOutputSchema,
});
export type CreateBaseAppFromCatalogOutput = z.infer<
	typeof CreateBaseAppFromCatalogOutputSchema
>;

// ============================================================
// Update Catalog App
// ============================================================

export const AppStatusSchema = z.enum([
	"ENABLED",
	"DISABLED",
	"PENDING",
	"DELISTED",
	"SUPPRESSED",
]);
export type AppStatus = z.infer<typeof AppStatusSchema>;

export const ReviewStatusSchema = z.enum(["RELEASED", "PENDING", "REJECTED"]);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

export const UpdateCatalogAppInputSchema = z.object({
	id: z.string().uuid(),
	slug: z.string().min(1).max(200).optional(),
	name: z.string().min(1).max(300).optional(),
	description: z.string().max(2000).optional(),
	modelDescription: z.string().max(2000).optional(),
	seoDescription: z.string().max(500).optional(),
	status: AppStatusSchema.optional(),
	category: CategorySchema.optional(),
	developer: z.string().max(300).optional(),
	website: z.string().url().optional(),
	privacyPolicy: z.string().url().optional(),
	termsOfService: z.string().url().optional(),
	logoUrl: z.string().url().optional(),
	logoUrlDark: z.string().url().optional(),
	connectorType: ConnectorTypeSchema.optional(),
	developerType: DeveloperTypeSchema.optional(),
	keywordsForDiscovery: z.array(z.string()).optional(),
	keywordsForTriggering: z.array(z.string()).optional(),
	examplePrompts: z.array(z.string()).optional(),
	isDiscoverable: z.boolean().optional(),
	baseUrl: z.string().url().optional(),
	toolSource: CatalogToolSourceSchema.optional(),
	authTypes: z
		.array(z.enum(["OAUTH", "API_KEY", "NONE"]))
		.min(1)
		.optional(),
	scanConnectionId: z.string().max(200).nullish(),
	scanOrganizationId: z.string().uuid().nullish(),
	scanConnectionHeader: z.string().max(100).nullish(),
	scanConnectionTemplate: z.string().max(200).nullish(),
});
export type UpdateCatalogAppInput = z.infer<typeof UpdateCatalogAppInputSchema>;

export const UpdateCatalogAppOutputSchema = CatalogAppDetailSchema.nullable();
export type UpdateCatalogAppOutput = z.infer<
	typeof UpdateCatalogAppOutputSchema
>;

// ============================================================
// Update Catalog Store Listing
// ============================================================

export const UpdateCatalogStoreListingInputSchema = z.object({
	id: z.string().uuid(),
	source: SourceSchema.optional(),
	sourceAppId: z.string().min(1).max(500).optional(),
	regions: z.array(z.string().min(1).max(20)).nullable().optional(),
	storeUrl: z.string().url().nullable().optional(),
	reviewStatus: ReviewStatusSchema.nullable().optional(),
	authRequired: z.boolean().nullable().optional(),
	storeLogoUrl: z.string().url().nullable().optional(),
	storeDescription: z.string().max(2000).nullable().optional(),
	popularityScore: z.number().int().nullable().optional(),
	trendingScore: z.number().int().nullable().optional(),
	rank: z.number().int().positive().nullable().optional(),
	worksWith: z.array(z.string().min(1).max(100)).nullable().optional(),
	lastSyncedAt: z.string().optional(),
});
export type UpdateCatalogStoreListingInput = z.infer<
	typeof UpdateCatalogStoreListingInputSchema
>;

export const UpdateCatalogStoreListingOutputSchema =
	CatalogStoreListingSchema.nullable();
export type UpdateCatalogStoreListingOutput = z.infer<
	typeof UpdateCatalogStoreListingOutputSchema
>;

// ============================================================
// Delete Catalog App
// ============================================================

export const DeleteCatalogAppInputSchema = z.object({
	id: z.string().uuid(),
});
export type DeleteCatalogAppInput = z.infer<typeof DeleteCatalogAppInputSchema>;

export const DeleteCatalogAppOutputSchema = z.object({
	success: z.boolean(),
	id: z.string(),
	name: z.string().nullable(),
});
export type DeleteCatalogAppOutput = z.infer<
	typeof DeleteCatalogAppOutputSchema
>;

export const MergeCatalogAppsInputSchema = z.object({
	/** The orphan/duplicate catalog app to merge and delete. */
	fromCatalogAppId: z.string().uuid(),
	/** The canonical catalog app to keep and fold listings onto. */
	intoCatalogAppId: z.string().uuid(),
	/** Preview the merge without mutating (default true). */
	dryRun: z.boolean().optional().default(true),
});
export type MergeCatalogAppsInput = z.infer<typeof MergeCatalogAppsInputSchema>;

export const MergeCatalogAppsOutputSchema = z.object({
	dryRun: z.boolean(),
	intoCatalogAppId: z.string(),
	intoSlug: z.string(),
	fromCatalogAppId: z.string(),
	fromSlug: z.string(),
	relistedListings: z.number().int(),
	droppedSnapshotRows: z.number().int(),
	movedChangeRows: z.number().int(),
	/** Apps whose catalogAppId moves to the canonical row instead of being unlinked. */
	repointedApps: z.number().int(),
	carriedScanConnection: z.boolean(),
	deletedOrphan: z.boolean(),
	summary: z.string(),
});
export type MergeCatalogAppsOutput = z.infer<
	typeof MergeCatalogAppsOutputSchema
>;

export const ReassignCatalogPlainSlugInputSchema = z.object({
	/** The plain vendor slug to reassign, e.g. `hubspot`. */
	slug: z.string().min(1),
	/** Preview the plan without mutating (default true). */
	dryRun: z.boolean().optional().default(true),
});
export type ReassignCatalogPlainSlugInput = z.infer<
	typeof ReassignCatalogPlainSlugInputSchema
>;

const CatalogPlainSlugPlanEntrySchema = z.object({
	catalogAppId: z.string(),
	slug: z.string().nullable(),
	installabilityState: CatalogInstallabilitySchema.shape.state,
	mcpToolCount: z.number().int(),
	sources: z.array(SourceSchema),
	baseAppId: z.string().nullable(),
});

export const ReassignCatalogPlainSlugOutputSchema = z.object({
	dryRun: z.boolean(),
	slug: z.string(),
	/** `reassign`: the winner takes the slug; `keep`: no better sibling; `blocked`: apps are built from the holder. */
	action: z.enum(["reassign", "keep", "blocked"]),
	reason: z.string(),
	holder: CatalogPlainSlugPlanEntrySchema,
	winner: CatalogPlainSlugPlanEntrySchema.nullable(),
	holderNextSlug: z.string().nullable(),
	/** Same-vendor siblings (website domain + name), best-first. */
	ranked: z.array(CatalogPlainSlugPlanEntrySchema),
	applied: z.boolean(),
});
export type ReassignCatalogPlainSlugOutput = z.infer<
	typeof ReassignCatalogPlainSlugOutputSchema
>;

// ============================================================
// Create from MCP Endpoint Schemas
// ============================================================

export const CreateFromEndpointInputSchema = z
	.object({
		name: z
			.string()
			.optional()
			.describe("Listing name, required when importing definitions"),
		description: z
			.string()
			.optional()
			.describe("Override the server-reported description"),
		category: CategorySchema.optional().describe("App category"),
		developer: z.string().optional().describe("Developer/company name"),
		website: z.string().url().optional().describe("Developer website URL"),
		logoUrl: z.string().url().optional().describe("Logo URL"),
		authType: z
			.enum(["OAUTH", "NONE", "API_KEY"])
			.optional()
			.default("NONE")
			.describe("Auth type required by this MCP server"),
		mcpEndpointUrl: z
			.url()
			.optional()
			.describe("The MCP server endpoint URL to scan"),
		authHeaders: z
			.record(z.string(), z.string())
			.optional()
			.describe(
				"Auth headers to send when scanning this MCP server (e.g., { Authorization: 'Bearer ...' }). Encrypted and persisted for periodic re-scans.",
			),
		connectionId: z
			.string()
			.optional()
			.describe(
				"Resolve auth from a Descope AIH outbound app connection (e.g., 'promptwatch-api-key'). The token is fetched from Descope Token Vault and combined with connectionHeader to build authHeaders automatically.",
			),
		connectionHeader: z
			.string()
			.optional()
			.default("Authorization")
			.describe(
				"Header name to use when resolving from connectionId (default: 'Authorization'). E.g., 'X-API-Key' for API key auth.",
			),
		connectionTemplate: z
			.string()
			.optional()
			.default("{token}")
			.describe(
				"Template for the header value when resolving from connectionId. Use {token} as placeholder. E.g., 'Bearer {token}' or '{token}'.",
			),
		definitions: z
			.strictObject({
				id: z.uuid().describe("Stable ID for reimporting this catalog listing"),
				tools: z
					.array(
						z.strictObject({
							name: z.string().min(1),
							title: z.string().optional(),
							description: z.string().optional(),
							inputSchema: ToolInputJsonSchemaSchema,
							outputSchema: ToolJsonSchemaSchema.optional(),
							annotations: ToolAnnotationsSchema.optional(),
							icons: z.array(ToolIconSchema).optional(),
							execution: z
								.strictObject({
									taskSupport: z
										.enum(TOOL_EXECUTION_TASK_SUPPORT_VALUES)
										.optional(),
								})
								.optional(),
							_meta: z.record(z.string(), JsonValueSchema).optional(),
						}),
					)
					.default([]),
				events: z
					.array(
						z.strictObject({
							name: z.string().min(1),
							description: z.string().optional(),
							delivery: z.array(z.enum(["poll", "webhook"])).min(1),
							inputSchema: ToolInputJsonSchemaSchema.optional(),
							payloadSchema: ToolJsonSchemaSchema.optional(),
						}),
					)
					.default([]),
			})
			.refine(({ tools, events }) => tools.length + events.length > 0, {
				message: "Supply at least one tool or event definition",
			})
			.refine(
				({ tools, events }) =>
					[tools, events].every(
						(items) =>
							new Set(items.map(({ name }) => name)).size === items.length,
					),
				{ message: "Tool and event names must be unique within their lists" },
			)
			.optional()
			.describe(
				"Tool and event definitions for a listing whose endpoint is supplied at install time",
			),
	})
	.refine(
		({ mcpEndpointUrl, definitions, authHeaders, connectionId }) =>
			!definitions ||
			(!mcpEndpointUrl &&
				authHeaders === undefined &&
				connectionId === undefined),
		{
			message:
				"Definition imports cannot include an upstream URL or scan credentials",
		},
	);

export type CreateFromEndpointInput = z.infer<
	typeof CreateFromEndpointInputSchema
>;

export const CreateFromEndpointOutputSchema = z.object({
	catalogApp: z.object({
		id: z.string(),
		slug: z.string().nullable(),
		name: z.string(),
		mcpEndpointNormalized: z.string().nullable(),
	}),
	created: z.boolean(),
	toolsDiscovered: z.number(),
	/** Null when tools/list was unavailable or incomplete. */
	signInRequiredToolsDiscovered: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.optional(),
	resourcesDiscovered: z.number(),
	promptsDiscovered: z.number(),
	eventsImported: z.number().int().nonnegative().optional(),
	transport: z.enum(["streamable-http", "sse"]).nullable(),
	serverName: z.string().nullable(),
	serverVersion: z.string().nullable(),
	healthStatus: z.string(),
	connectTimeMs: z.number().nullable(),
});
export type CreateFromEndpointOutput = z.infer<
	typeof CreateFromEndpointOutputSchema
>;

// ============================================================
// Sync Logs (Pipeline Insights)
// ============================================================

export const SyncLogSchema = z.object({
	id: z.string(),
	syncType: z.string(),
	source: z.string().nullable(),
	startedAt: z.string(),
	completedAt: z.string().nullable(),
	appsDiscovered: z.number().nullable(),
	appsUpdated: z.number().nullable(),
	appsRemoved: z.number().nullable(),
	appsFailed: z.number().nullable(),
	status: z.string().nullable(),
	error: z.string().nullable(),
});
export type SyncLog = z.infer<typeof SyncLogSchema>;

export const GetSyncLogsInputSchema = z.object({
	limit: z.number().int().min(1).max(50).optional().default(20),
});
export type GetSyncLogsInput = z.infer<typeof GetSyncLogsInputSchema>;

export const GetSyncLogsOutputSchema = z.object({
	logs: z.array(SyncLogSchema),
});
export type GetSyncLogsOutput = z.infer<typeof GetSyncLogsOutputSchema>;

/** One verified page of the guarded catalog history copy to LOGS_DB. */
export const CopyCatalogHistoryInputSchema = z.discriminatedUnion("table", [
	z.strictObject({
		table: z.literal("sync_logs"),
		before: z.iso.datetime({ precision: 3 }),
		after: z
			.strictObject({ startedAt: z.string().min(1), id: z.string().min(1) })
			.optional(),
	}),
	z.strictObject({
		table: z.literal("health_history"),
		before: z.iso.datetime({ precision: 3 }),
		after: z
			.strictObject({ checkedAt: z.string().min(1), id: z.string().min(1) })
			.optional(),
	}),
]);

export const CopyCatalogHistoryOutputSchema = z.strictObject({
	verifiedRows: z.int().nonnegative(),
	next: z
		.union([
			z.strictObject({ startedAt: z.string(), id: z.string() }),
			z.strictObject({ checkedAt: z.string(), id: z.string() }),
		])
		.nullable(),
});
