import {
	CatalogStoreListingSchema,
	CatalogToolSourceSchema,
	ConnectorTypeSchema,
	DeveloperTypeSchema,
	HealthStatusSchema,
	SourceSchema,
} from "@tedix/api-contract/schemas/catalog";
import {
	CatalogMcpPromptSchema,
	CatalogMcpResourceSchema,
	CatalogMcpResourceTemplateSchema,
	CatalogMcpSkillSchema,
	CatalogMcpToolWithMetricsSchema,
} from "@tedix/api-contract/schemas/catalog-mcp-surface";
import { QueryBooleanSchema } from "@tedix/api-contract/schemas/common";
import * as z from "zod";

// ============================================================
// App Summary Schema (for list views)
// ============================================================

export const CatalogAppSummarySchema = z.object({
	id: z.string(),
	slug: z.string().nullable(),
	name: z.string(),
	description: z.string().nullable(),
	logoUrl: z.string().nullable(),
	// Use string to accept any category from DB (may have values not in our enum)
	category: z.string().nullable(),
	developer: z.string().nullable(),
	website: z.string().nullable(),
	// Use string to accept any connector type from DB
	connectorType: z.string().nullable(),
	// Use string to accept any developer type from DB
	developerType: z.string().nullable(),
	hasWrites: z.boolean().nullable(),
	hasInteractive: z.boolean().nullable(),
	// Use string to accept any health status from DB
	healthStatus: z.string().nullable(),
	healthUptimePercent: z.number().nullable(),
	mcpToolCount: z.number().nullable(),
	screenshotUrl: z.string().nullable(),
});
export type CatalogAppSummary = z.infer<typeof CatalogAppSummarySchema>;

export const CatalogQualitySchema = z.object({
	score: z.number().min(0).max(100),
	label: z.enum(["Excellent", "Good", "Fair", "Thin"]),
	status: z.enum(["publishable", "thin", "needs_review", "quarantined"]),
	logoStatus: z.enum([
		"normalized",
		"inline_svg",
		"external_url",
		"internal_url",
		"missing",
	]),
	sourceConfidence: z.enum(["official", "high", "medium", "low"]),
	freshnessStatus: z.enum(["fresh", "aging", "stale", "unknown"]),
	signals: z.array(z.string()),
});
export type CatalogQuality = z.infer<typeof CatalogQualitySchema>;

export const CatalogInstallabilitySchema = z.object({
	installable: z.boolean(),
	state: z.enum([
		"installable",
		"listing_only",
		"service_connector",
		"needs_base_app",
		"needs_mcp_endpoint",
		"disabled",
	]),
	reason: z.string(),
	/** Why teams cannot add the app yet, in an operator's plain words. */
	note: z.string().optional(),
});
export type CatalogInstallability = z.infer<typeof CatalogInstallabilitySchema>;

/**
 * A publicly visible catalog row for the same vendor (same registrable website
 * domain and normalized name) as the app being viewed.
 */
export const CatalogAppVariantSchema = z.object({
	id: z.string(),
	slug: z.string().nullable(),
	name: z.string(),
	source: SourceSchema.nullable(),
	installabilityState: CatalogInstallabilitySchema.shape.state,
	mcpToolCount: z.number(),
});
export type CatalogAppVariant = z.infer<typeof CatalogAppVariantSchema>;

/**
 * Catalog App List Item - Extended summary for list views with more metadata
 * (Used by landing page catalog grid)
 */
export const CatalogAppListItemSchema = z.object({
	id: z.string(),
	source: SourceSchema.nullable(),
	sourceAppId: z.string().nullable(),
	slug: z.string().nullable(),
	regions: z.array(z.string()).nullable(),
	name: z.string(),
	description: z.string().nullable(),
	logoUrl: z.string().nullable(),
	/** Inline SVG logo from system_hints (raw SVG markup) */
	svgLogo: z.string().nullable().optional(),
	category: z.string().nullable(),
	developer: z.string().nullable(),
	website: z.string().nullable(),
	connectorType: z.string().nullable(),
	developerType: z.string().nullable(),
	hasWrites: z.boolean().nullable(),
	hasInteractive: z.boolean().nullable(),
	hasFileSearch: z.boolean().nullable(),
	keywordsForTriggering: z.array(z.string()).nullable(),
	version: z.string().nullable(),
	screenshotUrl: z.string().nullable(),
	healthStatus: z.string().nullable(),
	healthUptimePercent: z.number().nullable(),
	mcpToolCount: z.number().nullable(),
	sourceCreatedAt: z.string().nullable(),
	lastSyncedAt: z.string().nullable(),
	toolSource: CatalogToolSourceSchema.nullable(),
	quality: CatalogQualitySchema,
	installability: CatalogInstallabilitySchema,
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type CatalogAppListItem = z.infer<typeof CatalogAppListItemSchema>;

// ============================================================
// Full App Schema (for detail views)
// ============================================================

export const CatalogAppDetailSchema = z.object({
	// Identity
	id: z.string(),
	slug: z.string().nullable(),
	name: z.string(),
	description: z.string().nullable(),
	modelDescription: z.string().nullable(),

	// MCP Endpoint
	baseUrl: z.string().nullable(),
	mcpEndpointNormalized: z.string().nullable(),
	toolSource: CatalogToolSourceSchema.nullable(),

	// Classification (use string to accept any value from DB)
	connectorType: z.string().nullable(),
	distributionChannel: z.string().nullable(),
	developerType: z.string().nullable(),
	status: z.string().nullable(),

	// Branding (use string to accept any category from DB)
	category: z.string().nullable(),
	developer: z.string().nullable(),
	website: z.string().nullable(),
	privacyPolicy: z.string().nullable(),
	termsOfService: z.string().nullable(),
	logoUrl: z.string().nullable(),
	/** Inline SVG logo from system_hints (raw SVG markup) */
	svgLogo: z.string().nullable().optional(),
	logoUrlDark: z.string().nullable(),
	screenshots: z.array(z.string()).nullable(),

	// Discovery
	keywordsForDiscovery: z.array(z.string()).nullable(),
	keywordsForTriggering: z.array(z.string()).nullable(),

	// Capabilities
	hasWrites: z.boolean().nullable(),
	hasInteractive: z.boolean().nullable(),
	hasFileSearch: z.boolean().nullable(),
	hasDeepResearch: z.boolean().nullable(),
	hasSync: z.boolean().nullable(),
	authTypes: z.array(z.string()).nullable(),

	// MCP Server Metadata
	mcpServerName: z.string().nullable(),
	mcpServerVersion: z.string().nullable(),
	mcpToolCount: z.number().nullable(),
	/** Current catalog tools declaring OAuth with no anonymous alternative. */
	mcpSignInRequiredToolCount: z.number().int().nonnegative().optional(),
	mcpResourceCount: z.number().nullable(),
	mcpPromptCount: z.number().nullable(),
	mcpLastScannedAt: z.string().nullable(),
	mcpInstructions: z.string().nullable(),

	// Health Status (use string to accept any status from DB)
	healthStatus: z.string().nullable(),
	healthLastCheckedAt: z.string().nullable(),
	healthConnectTimeMs: z.number().nullable(),
	healthUptimePercent: z.number().nullable(),
	healthErrorMessage: z.string().nullable(),

	// Listing content
	screenshotUrl: z.string().nullable(),
	seoDescription: z.string().nullable(),
	socialLinks: z.array(z.string()).nullable(),
	examplePrompts: z
		.array(
			z.object({
				raw: z.string(),
				cleanPrompt: z.string(),
				appMention: z.string(),
				screenshotUrl: z.string().nullable().optional(),
				sourceFileId: z.string().nullable().optional(),
				confidence: z.number().nullable().optional(),
				source: z.enum(["markdown", "raw_html", "sync"]).optional(),
			}),
		)
		.nullable(),
	categories: z.array(z.string()).nullable(),

	// Computed discoverability insights (API-generated)
	discoverability: z.object({
		score: z.number().min(0).max(100),
		label: z.enum(["Excellent", "Good", "Fair", "Low"]),
		criteria: z.array(
			z.object({
				label: z.string(),
				score: z.number(),
				max: z.number(),
			}),
		),
		tips: z.array(
			z.object({
				tip: z.string(),
				priority: z.enum(["high", "medium", "low"]),
			}),
		),
	}),
	quality: CatalogQualitySchema,
	installability: CatalogInstallabilitySchema,

	// Timestamps
	lastSyncedAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	sourceCreatedAt: z.string().nullable(),

	// Same-vendor siblings ("Also available as ...")
	variants: z.array(CatalogAppVariantSchema).optional(),
	canonicalSlug: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Slug of the runnable same-vendor app when this app is a non-runnable variant hidden from catalog browsing; null otherwise.",
		),

	// Relations (populated when requested)
	storeListings: z.array(CatalogStoreListingSchema).optional(),
	tools: z.array(CatalogMcpToolWithMetricsSchema).optional(),
	resources: z.array(CatalogMcpResourceSchema).optional(),
	resourceTemplates: z.array(CatalogMcpResourceTemplateSchema).optional(),
	prompts: z.array(CatalogMcpPromptSchema).optional(),
	skills: z
		.array(CatalogMcpSkillSchema)
		.optional()
		.describe(
			"Populated when catalog detail relations are requested; omitted from lighter list projections.",
		),
});
export type CatalogAppDetail = z.infer<typeof CatalogAppDetailSchema>;

export const GetCatalogAppBySlugInputSchema = z.object({ slug: z.string() });
export const GetCatalogAppBySlugOutputSchema =
	CatalogAppDetailSchema.nullable();

// ============================================================
// List Apps Input/Output
// ============================================================

export const ListCatalogAppsInputSchema = z.strictObject({
	search: z.string().optional(),
	category: z.string().optional(),
	connectorType: ConnectorTypeSchema.optional(),
	developerType: DeveloperTypeSchema.optional(),
	hasInteractive: QueryBooleanSchema.optional(),
	hasWrites: QueryBooleanSchema.optional(),
	healthStatus: HealthStatusSchema.optional(),
	installable: QueryBooleanSchema.optional().describe(
		"Pass true for only the apps an organization can add now.",
	),
	region: z.string().optional(),
	source: SourceSchema.optional(),
	tag: z.string().optional(),
	sortBy: z
		.enum(["sourceCreatedAt", "updatedAt", "lastSyncedAt", "name", "relevance"])
		.optional(),
	sortDir: z.enum(["asc", "desc"]).optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	offset: z.coerce.number().int().min(0).default(0),
	includeVariants: QueryBooleanSchema.optional().describe(
		"Include non-runnable listings (listing-only, store-brokered, no MCP endpoint) that a runnable same-vendor app already covers. Hidden by default.",
	),
});
export type ListCatalogAppsInput = z.infer<typeof ListCatalogAppsInputSchema>;

export const ListCatalogAppsOutputSchema = z.object({
	apps: z.array(CatalogAppListItemSchema),
	total: z.number(),
	pagination: z.object({
		limit: z.number(),
		offset: z.number(),
		hasMore: z.boolean(),
	}),
});
export type ListCatalogAppsOutput = z.infer<typeof ListCatalogAppsOutputSchema>;
