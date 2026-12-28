import { CatalogToolSourceSchema } from "@tedix/api-contract/schemas/catalog";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import * as z from "zod";

// ============================================================
// Catalog Tool Provenance Maintenance
// ============================================================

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

export const WriteCapabilityReportSchema = z.object({
	checkedAt: z.string(),
	totalTools: z.number().int(),
	totalApps: z.number().int(),
	listed: z.number().int(),
	truncated: z.boolean(),
	items: z.array(UnclassifiedWriteCapabilityItemSchema),
	summary: z.string(),
});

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

// ============================================================
// Tool Propagation (base app → explicit custom forks)
// ============================================================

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
