import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	AuthType,
	CatalogApp,
	Category,
	ConnectorType,
	DeveloperType,
	DistributionChannel,
	ReviewStatus,
	Source,
} from "../../schema/catalog";

/**
 * Input for syncing an app from a store (ChatGPT, Claude, etc.)
 * This is the new multi-store aware input format
 */
export interface SyncCatalogAppInput {
	// App identity from the source store
	source: Source;
	sourceAppId: string;
	/** Original submission/creation time in the source store */
	sourceCreatedAt?: string | null;

	// Core app data
	name: string;
	description?: string | null;
	modelDescription?: string | null;
	baseUrl?: string | null; // MCP endpoint URL
	mcpMetadata?: CatalogApp["mcpMetadata"];

	// Classification
	connectorType: ConnectorType;
	distributionChannel?: DistributionChannel | null;
	developerType?: DeveloperType | null;
	status?: string | null;

	// Branding
	category?: Category | null;
	developer?: string | null;
	website?: string | null;
	privacyPolicy?: string | null;
	termsOfService?: string | null;
	logoUrl?: string | null;
	logoUrlDark?: string | null;
	service?: string | null;

	// App Metadata
	version?: string | null;
	versionId?: string | null;
	versionNotes?: string | null;
	seoDescription?: string | null;
	screenshots?: string[] | null;
	categories?: string[] | null;
	subCategories?: string[] | null;

	// Capabilities
	hasWrites?: boolean;
	hasInteractive?: boolean;
	hasFileSearch?: boolean;
	hasDeepResearch?: boolean;
	hasSync?: boolean;

	// Auth
	authTypes?: AuthType[] | null;
	authRequired?: boolean;

	// Discovery
	isDiscoverable?: boolean;
	keywordsForDiscovery?: string[] | null;
	keywordsForTriggering?: string[] | null;

	// Store-specific
	regions?: string[] | null;
	storeUrl?: string | null;
	reviewStatus?: ReviewStatus | null;
	supportsFullActions?: boolean | null;
	safetyStatus?: string | null;

	// System Hints (JSON blob — tierLevel, isDangerous, badgeText, etc.)
	systemHints?: {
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
	} | null;

	// Quality scores from registry metadata.
	scores?: {
		overall?: number | null;
		schemaQuality?: number | null;
		capabilityBreadth?: number | null;
		freshness?: number | null;
		standards?: number | null;
		trust?: number | null;
		lastCalculatedAt?: string | null;
		implementsRetrievable?: boolean | null;
		retrievableReason?: string | null;
	} | null;

	// Documentation & Support
	documentationUrl?: string | null;
	supportUrl?: string | null;

	// Rich Content (stored as JSON blob due to D1 100-column limit)
	richContent?: {
		htmlDescription?: string | null;
		heroVideoId?: string | null;
		heroVideoPreviewLink?: string | null;
		installCommand?: string | null;
		serverLabel?: string | null;
		publishedAt?: string | null;
		sourceUpdatedAt?: string | null;
		screenshotUrl?: string | null;
		enrichmentError?: string | null;
	} | null;

	// Per-store scoring (stored on store_listings, not catalog entry)
	popularityScore?: number | null;
	trendingScore?: number | null;
	rank?: number | null;
	worksWith?: string[] | null;

	// Directory tracking
	seenInDirectory?: boolean;

	// Raw data for preservation
	rawData?: Record<string, JsonValue> | null;
}

export interface SyncCatalogAppOptions {
	allowCreate?: boolean;
	/** Use the submitted definition ID as the catalog ID, isolated from vendor matching. */
	definitionImport?: boolean;
	/** Allocate this ID for a tenant OpenAPI entry, without matching other vendors' entries. */
	tenantOpenApiCatalogId?: string;
	/** The catalog feed's `rawData` key and `snapshotFeed` value
	 * (`CATALOG_FEED_NAME`); without it, feed-specific merging is skipped. */
	feedKey?: string;
	/** The installation's trusted public asset base (`ASSETS_URL`). */
	assetBaseUrl?: string;
}
