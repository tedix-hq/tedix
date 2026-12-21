/**
 * Shared catalog schemas for enums, store listings, categories, health, and changelogs.
 */

import * as z from "zod";

// ============================================================
// Enums
// ============================================================

export const SourceSchema = z.enum([
	"chatgpt",
	"claude",
	"gemini",
	"copilot",
	"official",
	"tedix",
	"tedi",
	"community",
	"manual",
]);
export type Source = z.infer<typeof SourceSchema>;

export const CatalogToolSourceSchema = z.enum([
	"upstream_mcp",
	"tedix_app",
	"openapi",
	"google-discovery",
]);
export type CatalogToolSource = z.infer<typeof CatalogToolSourceSchema>;

export const ConnectorTypeSchema = z.enum([
	"MCP",
	"SERVICE",
	"FIRST_PARTY_ECOSYSTEM",
	"NATIVE",
]);
export type ConnectorType = z.infer<typeof ConnectorTypeSchema>;

export const DeveloperTypeSchema = z.enum([
	"TRUSTED_PARTNER",
	"OAI",
	"THIRD_PARTY",
	"UNTRUSTED",
]);
export type DeveloperType = z.infer<typeof DeveloperTypeSchema>;

export const CategorySchema = z.enum([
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
]);
export type Category = z.infer<typeof CategorySchema>;

export const HealthStatusSchema = z.enum([
	"healthy",
	"degraded",
	"unhealthy",
	"requires_auth",
	"blocked",
	"unsupported",
	"unknown",
]);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

// ============================================================
// Store Listing Schema
// ============================================================

export const CatalogSearchObservationSchema = z.object({
	checkedAt: z.iso.datetime({ offset: true }),
	matchedCount: z.number().int().nonnegative(),
	queryCount: z.number().int().positive(),
	pluginId: z.string().nullable(),
	tier: z.string().nullable(),
});

export const CatalogStoreListingSchema = z.object({
	searchObservation: CatalogSearchObservationSchema.optional(),
	id: z.string(),
	source: SourceSchema,
	sourceAppId: z.string(),
	regions: z.array(z.string()).nullable(),
	storeUrl: z.string().nullable(),
	reviewStatus: z.string().nullable(),
	authRequired: z.boolean().nullable(),
	storeLogoUrl: z.string().nullable(),
	storeDescription: z.string().nullable(),
	lastSyncedAt: z.string(),
});
export type CatalogStoreListing = z.infer<typeof CatalogStoreListingSchema>;

export const CatalogEmptyInputSchema = z.object({});

// ============================================================
// Category Counts
// ============================================================

export const CategoryCountSchema = z.object({
	name: z.string(),
	label: z.string(),
	count: z.number(),
});
export type CategoryCount = z.infer<typeof CategoryCountSchema>;

export const GetCategoriesOutputSchema = z.array(CategoryCountSchema);
export type GetCategoriesOutput = z.infer<typeof GetCategoriesOutputSchema>;

// ============================================================
// Statistics
// ============================================================

export const CatalogStatsSchema = z.object({
	total: z.number(),
	mcp: z.number(),
	withInteractive: z.number(),
	withWrites: z.number(),
	sourceBreakdown: z.array(
		z.object({
			source: z.string(),
			count: z.number(),
		}),
	),
	lastSyncedAt: z.string().nullable(),
	syncSource: z.string().nullable(),
	autoSyncEnabledBaseApps: z.number().optional(),
});
export type CatalogStats = z.infer<typeof CatalogStatsSchema>;

// ============================================================
// Health Summary
// ============================================================

export const HealthSummarySchema = z.object({
	total: z.number(),
	healthy: z.number(),
	degraded: z.number(),
	unhealthy: z.number(),
	requiresAuth: z.number(),
	blocked: z.number(),
	unsupported: z.number(),
	unknown: z.number(),
	qualityScorecard: z.object({
		version: z.literal("catalog_quality_v1"),
		score: z.number().min(0).max(100),
		grade: z.enum(["healthy", "needs_attention", "critical"]),
		measuredAt: z.string(),
		dimensions: z.object({
			healthClassifiedPercent: z.number().min(0).max(100),
			freshProtocolPercent: z.number().min(0).max(100),
			backlogClearPercent: z.number().min(0).max(100),
		}),
		remediation: z.array(
			z.object({
				key: z.enum([
					"scan_backlog",
					"unhealthy_inventory",
					"protocol_freshness",
				]),
				severity: z.enum(["warning", "critical"]),
				count: z.number().int().nonnegative(),
				action: z.string(),
			}),
		),
	}),
	protocolInventory: z.object({
		modern2026: z.number(),
		unknown: z.number(),
		freshWithin24h: z.object({
			modern2026: z.number(),
			unknown: z.number(),
		}),
		staleOrUnscanned: z.number(),
		enabled: z.object({
			total: z.number(),
			modern2026: z.number(),
			unknown: z.number(),
			freshWithin24h: z.object({
				modern2026: z.number(),
				unknown: z.number(),
			}),
			staleOrUnscanned: z.number(),
		}),
		tedixOwned: z.object({
			total: z.number(),
			modern2026: z.number(),
			unknown: z.number(),
			freshWithin24h: z.object({
				modern2026: z.number(),
				unknown: z.number(),
			}),
			staleOrUnscanned: z.number(),
			apps: z.array(
				z.object({
					slug: z.string(),
					endpoint: z.string().url(),
					protocolVersion: z
						.string()
						.nullable()
						.describe(
							"Null when the latest Tedix-owned endpoint scan did not negotiate a revision.",
						),
					protocolEra: z.enum(["modern_2026", "unknown"]),
					healthStatus: z
						.string()
						.nullable()
						.describe(
							"Null until the Tedix-owned endpoint has a persisted health result.",
						),
					protocolObservedAt: z
						.string()
						.nullable()
						.describe(
							"Null until a scan successfully negotiates a protocol revision with the Tedix-owned endpoint.",
						),
				}),
			),
			appsTruncated: z.boolean(),
		}),
	}),
	scanBacklog: z
		.object({
			totalEnabledMcp: z.number(),
			dueNow: z.number(),
			staleOver24h: z.number(),
			staleOver7d: z.number(),
			skippedRequiresAuth: z.number(),
			skippedBlocked: z.number(),
			blockedZeroToolCandidates: z.number(),
			unhealthyZeroToolCandidates: z.number(),
		})
		.optional(),
});
export type HealthSummary = z.infer<typeof HealthSummarySchema>;

// ============================================================
// Changelog Schemas
// ============================================================

export const CatalogChangeSchema = z.object({
	id: z.string(),
	catalogAppId: z.string(),
	changeType: z.enum(["added", "removed", "updated", "version_bump"]),
	fieldName: z.string().nullable(),
	oldValue: z.string().nullable(),
	newValue: z.string().nullable(),
	versionBefore: z.string().nullable(),
	versionAfter: z.string().nullable(),
	detectedAt: z.string(),
	syncLogId: z.string().nullable(),
});
export type CatalogChange = z.infer<typeof CatalogChangeSchema>;

export const GetAppChangelogInputSchema = z.object({
	id: z.string(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type GetAppChangelogInput = z.infer<typeof GetAppChangelogInputSchema>;

export const GetAppChangelogOutputSchema = z.object({
	changes: z.array(CatalogChangeSchema),
	total: z.number(),
});
export type GetAppChangelogOutput = z.infer<typeof GetAppChangelogOutputSchema>;

export const GetRecentChangesInputSchema = z.object({
	limit: z.coerce.number().int().min(1).max(200).default(100),
	changeType: z
		.enum(["added", "removed", "updated", "version_bump"])
		.optional(),
});
export type GetRecentChangesInput = z.infer<typeof GetRecentChangesInputSchema>;

export const GetRecentChangesOutputSchema = z.object({
	changes: z.array(CatalogChangeSchema),
	total: z.number(),
});
export type GetRecentChangesOutput = z.infer<
	typeof GetRecentChangesOutputSchema
>;
