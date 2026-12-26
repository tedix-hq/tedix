import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * App Catalog - Multi-Store AI App Directory
 *
 * Architecture: One app per MCP server, not per store.
 * Apps published across multiple stores are deduplicated by normalized MCP endpoint.
 *
 * Data sources:
 * - ChatGPT: https://chatgpt.com/apps
 * - Claude: Anthropic's MCP servers
 * - Gemini: Google's AI app ecosystem
 * - Copilot: Microsoft's Copilot extensions
 *
 * Table hierarchy:
 * - app_catalog (main) - one row per unique MCP endpoint
 * Then app_catalog_store_listings - per-store metadata (1:N)
 * Then app_catalog_mcp_tools - discovered tool schemas (1:N)
 * Then app_catalog_health_history - health check history (1:N)
 */

// ============================================
// Enums
// ============================================

// Source platforms
export const sourceEnum = [
	"chatgpt",
	"claude",
	"gemini",
	"copilot",
	"official",
	"tedix",
	"tedi",
	"community",
	"manual",
] as const;
export type Source = (typeof sourceEnum)[number];

// Source of truth for the catalog tool snapshot.
export const catalogToolSourceEnum = [
	"upstream_mcp",
	"tedix_app",
	"openapi",
	"google-discovery",
] as const;
export type CatalogToolSource = (typeof catalogToolSourceEnum)[number];

// Connector types from OpenAI
export const connectorTypeEnum = [
	"MCP",
	"SERVICE",
	"FIRST_PARTY_ECOSYSTEM",
	"NATIVE",
] as const;
export type ConnectorType = (typeof connectorTypeEnum)[number];

// Distribution channels
export const distributionChannelEnum = [
	"ECOSYSTEM_DIRECTORY",
	"DEFAULT_OAI_CATALOG",
	"INDIVIDUAL",
] as const;
export type DistributionChannel = (typeof distributionChannelEnum)[number];

// Developer types
export const developerTypeEnum = [
	"TRUSTED_PARTNER",
	"OAI",
	"THIRD_PARTY",
	"UNTRUSTED",
] as const;
export type DeveloperType = (typeof developerTypeEnum)[number];

// App status. SUPPRESSED is a removal-request tombstone: the row keeps only
// its match keys so a store refresh recognises it, never republishes it.
export const appStatusEnum = [
	"ENABLED",
	"DISABLED",
	"PENDING",
	"DELISTED",
	"SUPPRESSED",
] as const;
export type AppStatus = (typeof appStatusEnum)[number];

// Review status
export const reviewStatusEnum = ["RELEASED", "PENDING", "REJECTED"] as const;
export type ReviewStatus = (typeof reviewStatusEnum)[number];

// Auth types
export const authTypeEnum = ["OAUTH", "NONE", "API_KEY"] as const;
export type AuthType = (typeof authTypeEnum)[number];

// Category enum (from OpenAI's branding.category + additional)
export const categoryEnum = [
	"PRODUCTIVITY",
	"DEVELOPER_TOOLS",
	"LIFESTYLE",
	"FINANCE",
	"TRAVEL",
	"DESIGN",
	"EDUCATION",
	"ENTERTAINMENT",
	"SOCIAL",
	"BUSINESS",
	"HEALTH",
	"NEWS",
	"SHOPPING",
	"UTILITIES",
	"COLLABORATION",
	"FOOD",
	"BUSINESS_AND_ANALYTICS",
	"MESSAGING_AND_SOCIAL",
] as const;
export type Category = (typeof categoryEnum)[number];

// Unified health status enum
export const healthStatusEnum = [
	"healthy", // Connected, all features working
	"degraded", // Connected but some features failed (e.g., listResources error)
	"unhealthy", // Failed to connect (timeout, DNS, TLS errors)
	"requires_auth", // 401/403 - NOT penalized in uptime calculations
	"blocked", // Blocked by anti-bot, WAF, or IP allowlist controls
	"unsupported", // Transport not supported (neither streamable-http nor sse)
	"unknown", // Never checked
] as const;
export type HealthStatus = (typeof healthStatusEnum)[number];
// MCP Server Capabilities type
export type ServerCapabilities = {
	extensions?: Record<string, JsonValue>;
	experimental?: Record<string, JsonValue>;
	logging?: Record<string, JsonValue>;
	prompts?: { listChanged?: boolean };
	resources?: { subscribe?: boolean; listChanged?: boolean };
	tools?: { listChanged?: boolean };
	sampling?: Record<string, JsonValue>;
	roots?: { listChanged?: boolean };
};

// ============================================
// Main Table: app_catalog
// ============================================

/**
 * Main table for App Catalog entries
 * One row per unique MCP endpoint (deduplicated across stores)
 */
export const appCatalog = sqliteTable(
	"app_catalog",
	{
		// ========================================
		// Primary Identity
		// ========================================
		id: text("id").primaryKey(), // Internal UUID
		/** SEO-friendly URL slug; one holder per slug. */
		slug: text("slug").unique(),

		// ========================================
		// Basic Info
		// ========================================
		name: text("name").notNull(),
		description: text("description"),
		modelDescription: text("model_description"), // Description for the model

		// ========================================
		// MCP Endpoint (Deduplication Keys)
		// ========================================
		baseUrl: text("base_url"), // Raw value from source (preserved)
		mcpEndpointNormalized: text("mcp_endpoint_normalized"), // Canonical form for dedup
		mcpEndpointHash: text("mcp_endpoint_hash"), // SHA256 for fast dedup (unique via index)

		// ========================================
		// Classification
		// ========================================
		connectorType: text("connector_type").$type<ConnectorType>().notNull(),
		distributionChannel: text(
			"distribution_channel",
		).$type<DistributionChannel>(),
		developerType: text("developer_type").$type<DeveloperType>(),
		status: text("status").$type<AppStatus>().default("ENABLED"),

		// ========================================
		// Branding & Developer Info
		// ========================================
		category: text("category").$type<Category>(),
		developer: text("developer"),
		website: text("website"),
		privacyPolicy: text("privacy_policy"),
		termsOfService: text("terms_of_service"),
		isDiscoverable: integer("is_discoverable", { mode: "boolean" }).default(
			true,
		),
		/**
		 * Precomputed by `refreshCatalogShadowedVariants`: true when the public
		 * catalog list hides this row behind a better same-vendor sibling.
		 */
		exploreShadowed: integer("explore_shadowed", { mode: "boolean" })
			.notNull()
			.default(false),

		// ========================================
		// URLs and Endpoints
		// ========================================
		service: text("service"), // Service identifier
		logoUrl: text("logo_url"),
		logoUrlDark: text("logo_url_dark"),

		// ========================================
		// Discovery and Triggering
		// ========================================
		keywordsForDiscovery: text("keywords_for_discovery", {
			mode: "json",
		}).$type<string[] | null>(),
		keywordsForTriggering: text("keywords_for_triggering", {
			mode: "json",
		}).$type<string[] | null>(),

		// ========================================
		// App Metadata
		// ========================================
		version: text("version"),
		versionId: text("version_id"),
		versionNotes: text("version_notes"),
		reviewStatus: text("review_status").$type<ReviewStatus>(),
		seoDescription: text("seo_description"),
		screenshots: text("screenshots", { mode: "json" }).$type<string[] | null>(),
		categories: text("categories", { mode: "json" }).$type<string[] | null>(),
		subCategories: text("sub_categories", { mode: "json" }).$type<
			string[] | null
		>(),

		// ========================================
		// Capabilities (merged from all stores)
		// ========================================
		hasWrites: integer("has_writes", { mode: "boolean" }).default(false),
		hasInteractive: integer("has_interactive", { mode: "boolean" }).default(
			false,
		),
		hasFileSearch: integer("has_file_search", { mode: "boolean" }).default(
			false,
		),
		hasDeepResearch: integer("has_deep_research", { mode: "boolean" }).default(
			false,
		),
		hasSync: integer("has_sync", { mode: "boolean" }).default(false),

		// ========================================
		// Auth Configuration
		// ========================================
		authTypes: text("auth_types", { mode: "json" }).$type<AuthType[]>(),
		supportsFullActions: integer("supports_full_actions", { mode: "boolean" }),

		// ========================================
		// MCP Tool/Resource/Prompt Counts (top-level, used in sorting)
		// ========================================
		mcpToolCount: integer("mcp_tool_count").default(0),
		mcpResourceCount: integer("mcp_resource_count").default(0),
		mcpPromptCount: integer("mcp_prompt_count").default(0),

		// ========================================
		// MCP Protocol Feature Tracking
		// ========================================
		protocolVersion: text("protocol_version"), // negotiated MCP revision, including 2026-07-28
		supportsResources: integer("supports_resources", {
			mode: "boolean",
		}).default(false),
		supportsPrompts: integer("supports_prompts", { mode: "boolean" }).default(
			false,
		),
		supportsSampling: integer("supports_sampling", { mode: "boolean" }).default(
			false,
		),
		supportsRoots: integer("supports_roots", { mode: "boolean" }).default(
			false,
		),

		// ========================================
		// Health Status (top-level, indexed)
		// ========================================
		healthStatus: text("health_status")
			.$type<HealthStatus>()
			.default("unknown"),

		// ========================================
		// Policy Info
		// ========================================
		safetyStatus: text("safety_status"),

		// ========================================
		// MCP Server Metadata (JSON blob)
		// ========================================
		mcpMetadata: text("mcp_metadata", { mode: "json" }).$type<{
			serverName?: string | null;
			serverVersion?: string | null;
			lastScannedAt?: string | null;
			protocolObservedAt?: string | null;
			capabilities?: ServerCapabilities | null;
			instructions?: string | null;
		}>(),

		// ========================================
		// Health Check Data (JSON blob, healthStatus stays top-level)
		// ========================================
		healthData: text("health_data", { mode: "json" }).$type<{
			lastCheckedAt?: string | null;
			connectTimeMs?: number | null;
			uptimePercent?: number | null;
			consecutiveFailures?: number | null;
			errorMessage?: string | null;
			transportUsed?: string | null;
		}>(),

		// ========================================
		// Quality Scores + Conformance (JSON blob)
		// ========================================
		scores: text("scores", { mode: "json" }).$type<{
			overall?: number | null;
			schemaQuality?: number | null;
			missingOutputSchemaTools?: string[];
			capabilityBreadth?: number | null;
			freshness?: number | null;
			standards?: number | null;
			trust?: number | null;
			lastCalculatedAt?: string | null;
			implementsRetrievable?: boolean | null;
			retrievableReason?: string | null;
		}>(),

		// ========================================
		// System Hints from ChatGPT (JSON blob)
		// ========================================
		systemHints: text("system_hints", { mode: "json" }).$type<{
			tierLevel?: string | null;
			isDangerous?: boolean | null;
			badgeText?: string | null;
			estimatedDurationSeconds?: number | null;
			isFeatured?: boolean | null;
			svgLogo?: string | null;
			keywordInvocations?: string[] | null;
			actionLabel?: string | null;
			shortLabel?: string | null;
			suggestedPromptTheme?: string | null;
			allowInTemporaryChat?: boolean | null;
			persistBetweenMessages?: boolean | null;
		}>(),

		// ========================================
		// First-Seen Tracking (JSON blob)
		// ========================================
		firstSeen: text("first_seen", { mode: "json" }).$type<{
			at?: string | null;
			releasedAt?: string | null;
			inDirectoryAt?: string | null;
		}>(),

		// ========================================
		// Rich Content + Enrichment (JSON blob)
		// ========================================
		richContent: text("rich_content", { mode: "json" }).$type<{
			// Original fields
			htmlDescription?: string | null;
			heroVideoId?: string | null;
			heroVideoPreviewLink?: string | null;
			installCommand?: string | null;
			serverLabel?: string | null;
			publishedAt?: string | null;
			sourceUpdatedAt?: string | null;
			enrichmentError?: string | null;
			// Absorbed from enrichment columns
			screenshotUrl?: string | null;
			enrichedDescription?: string | null;
			socialLinks?: string[] | null;
			enrichedAt?: string | null;
			enrichmentSource?: string | null;
			enrichmentFailedAt?: string | null;
			enrichmentSkipped?: boolean | null;
			enrichmentExempt?: boolean | null;
			// Set by catalog operators. Feed syncs never write these two.
			/** Shown instead of the feed's description. */
			operatorDescription?: string | null;
			/** Why teams cannot add this app yet, in plain words. */
			unavailableReason?: string | null;
			examplePrompts?: Array<{
				raw: string;
				cleanPrompt: string;
				appMention: string;
				screenshotUrl?: string | null;
				sourceFileId?: string | null;
				confidence?: number | null;
			}> | null;
		}>(),

		// ========================================
		// Documentation & Support
		// ========================================
		documentationUrl: text("documentation_url"),
		supportUrl: text("support_url"),

		// ========================================
		// Scan Auth Credentials (encrypted)
		// ========================================
		scanAuthHeaders: text("scan_auth_headers"), // Encrypted JSON: Record<string,string>

		// Vault-based credential resolution for periodic scans.
		// When set, the scan workflow resolves a fresh token instead of relying
		// on the (potentially expired) scanAuthHeaders snapshot.
		scanConnectionId: text("scan_connection_id"),
		scanConnectionHeader: text("scan_connection_header"), // e.g. "Authorization"
		scanConnectionTemplate: text("scan_connection_template"), // e.g. "Bearer {token}"
		scanOrganizationId: text("scan_organization_id"),
		// When set, the vault-resolved credential (raw `client_id:client_secret`)
		// is exchanged at this OAuth2 token endpoint via the `client_credentials`
		// grant before templating — mirrors the runtime handler so M2M MCP servers
		// re-scan with a fresh short-lived Bearer instead of a stored,
		// expiring token snapshot.
		scanClientCredentialsTokenUrl: text("scan_client_credentials_token_url"),

		// ========================================
		// Raw Data & Sync Metadata
		// ========================================
		rawData: text("raw_data", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		sourceCreatedAt: text("source_created_at"),
		lastSyncedAt: text("last_synced_at").notNull(),
		syncSource: text("sync_source").default("api"), // 'api' | 'scrape'
		toolSource: text("tool_source", { enum: catalogToolSourceEnum })
			.notNull()
			.default("upstream_mcp"),

		// ========================================
		// Timestamps
		// ========================================
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
		/**
		 * Stored `catalogVendorKeySql` (`domain|name`), refreshed with
		 * `explore_shadowed` by every write batch that can change it, so the
		 * vendor-variant lookup is an index hit instead of computing the key for
		 * every catalog row (~100 ms per detail view on 2026-10-12).
		 */
		vendorKey: text("vendor_key"),
	},
	(table) => [
		index("app_catalog_name_idx").on(table.name),
		index("app_catalog_public_browse_name_idx")
			.on(table.name)
			.where(
				sql`${table.isDiscoverable} = 1 AND ${table.status} = 'ENABLED' AND ${table.reviewStatus} = 'RELEASED' AND ${table.developerType} IN ('TRUSTED_PARTNER', 'OAI', 'THIRD_PARTY')`,
			),
		index("app_catalog_explore_name_idx")
			.on(table.name)
			.where(
				sql`${table.isDiscoverable} = 1 AND ${table.status} = 'ENABLED' AND ${table.reviewStatus} = 'RELEASED' AND ${table.developerType} IN ('TRUSTED_PARTNER', 'OAI', 'THIRD_PARTY') AND ${table.exploreShadowed} = 0`,
			),
		index("app_catalog_vendor_key_idx").on(table.vendorKey),
		index("app_catalog_slug_idx").on(table.slug),
		index("app_catalog_connector_type_idx").on(table.connectorType),
		index("app_catalog_category_idx").on(table.category),
		index("app_catalog_distribution_channel_idx").on(table.distributionChannel),
		index("app_catalog_status_idx").on(table.status),
		index("app_catalog_is_discoverable_idx").on(table.isDiscoverable),
		index("app_catalog_developer_type_idx").on(table.developerType),
		index("app_catalog_health_status_idx").on(table.healthStatus),
		index("app_catalog_mcp_endpoint_idx").on(table.mcpEndpointNormalized),
		index("app_catalog_tool_source_idx").on(table.toolSource),
		// Unique index for MCP endpoint deduplication (NULLs are allowed and distinct)
		uniqueIndex("app_catalog_mcp_endpoint_hash_unique").on(
			table.mcpEndpointHash,
		),
	],
);

// ============================================
// Public browse totals, maintained atomically by catalog write triggers.
// ============================================

export const appCatalogBrowseTotals = sqliteTable("app_catalog_browse_totals", {
	id: text("id").primaryKey(),
	total: integer("total").notNull(),
	exploreTotal: integer("explore_total").notNull(),
});

export const appCatalogCategoryTotals = sqliteTable(
	"app_catalog_category_totals",
	{
		category: text("category").primaryKey(),
		total: integer("total").notNull(),
	},
	(table) => [
		index("app_catalog_category_total_idx").on(table.total, table.category),
	],
);

// ============================================
// Store Listings Table (Per-Store Metadata)
// ============================================

/**
 * Store listings for each catalog app
 * One app can have multiple store listings (ChatGPT, Claude, Gemini, etc.)
 */
export const appCatalogStoreListings = sqliteTable(
	"app_catalog_store_listings",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),

		// Store identification
		source: text("source").$type<Source>().notNull(), // chatgpt, claude, gemini, copilot
		sourceAppId: text("source_app_id").notNull(), // Store-specific ID

		// Per-store metadata
		regions: text("regions", { mode: "json" }).$type<string[]>(),
		storeUrl: text("store_url"), // Direct link to store listing
		reviewStatus: text("review_status").$type<ReviewStatus>(),
		authRequired: integer("auth_required", { mode: "boolean" }).default(false),

		// Store-specific branding (if different from main)
		storeLogoUrl: text("store_logo_url"),
		storeDescription: text("store_description"),

		// Per-store scoring/ranking (source-specific, not cross-store)
		popularityScore: integer("popularity_score"),
		trendingScore: integer("trending_score"),
		rank: integer("rank"),
		worksWith: text("works_with", { mode: "json" }).$type<string[]>(),

		// Sync metadata
		lastSyncedAt: text("last_synced_at").notNull(),
		rawData: text("raw_data", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		// Each sourceAppId must be unique per source
		uniqueIndex("store_listings_source_id_unique").on(
			table.source,
			table.sourceAppId,
		),
		// Listing hydration and the primary-source subquery look up by app; without
		// this every lookup scanned all ~10.6k listings (2026-10-12).
		index("store_listings_catalog_app_idx").on(table.catalogAppId),
	],
);

export type CatalogApp = typeof appCatalog.$inferSelect;
export type NewCatalogApp = typeof appCatalog.$inferInsert;

// JSON blob helper types
export type SystemHints = NonNullable<CatalogApp["systemHints"]>;
export type HealthData = NonNullable<CatalogApp["healthData"]>;
export type Scores = NonNullable<CatalogApp["scores"]>;
export type McpMetadata = NonNullable<CatalogApp["mcpMetadata"]>;
export type FirstSeen = NonNullable<CatalogApp["firstSeen"]>;
export type RichContent = NonNullable<CatalogApp["richContent"]>;

export type CatalogStoreListing = typeof appCatalogStoreListings.$inferSelect;
export type NewCatalogStoreListing =
	typeof appCatalogStoreListings.$inferInsert;
