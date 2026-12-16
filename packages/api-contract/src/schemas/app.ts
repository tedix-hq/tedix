/**
 * App Schemas for oRPC Contracts
 * Zod schemas for App entity validation
 */

import { SURFACE_SLUG_PATTERN } from "@tedix/tenant-directory";
import * as z from "zod";
import {
	AppBrandingSchema,
	BlogConfigSchema,
	ContentAIConfigSchema,
	ContentToolUIConfigSchema,
} from "@tedix/api-contract/schemas/app-content-config";
import {
	AppCapabilitiesSchema,
	McpConfigSchema,
	VerticalSchema,
} from "@tedix/api-contract/schemas/app-mcp-config";
import { JsonValueSchema } from "./common";
import { ExtractionConfigExpandedSchema } from "./extraction-config";

// =============================================================================
// ENUMS
// =============================================================================

/**
 * App visibility options
 * - public: Visible in cross-app aggregator (global search)
 * - private: Only visible via app-specific MCP endpoint
 * - disabled: Hidden from all MCP agents (admin-only access)
 */
export const AppVisibilitySchema = z.enum(["public", "private", "disabled"]);
export type AppVisibility = z.infer<typeof AppVisibilitySchema>;

/**
 * Discovery pipeline status
 * - pending: Initial state
 * - discovered: Domain validated and reachable
 * - scraping: Firecrawl job in progress
 * - scraped: Content extracted successfully
 * - failed: Discovery/scraping failed
 */
export const DiscoveryStatusSchema = z.enum([
	"pending",
	"discovered",
	"scraping",
	"scraped",
	"failed",
]);
export type DiscoveryStatus = z.infer<typeof DiscoveryStatusSchema>;

/**
 * App Store submission status
 * - draft: Not yet submitted
 * - pending_verification: Domain verification in progress
 * - pending_review: Submitted for review
 * - approved: Live in App Store
 * - rejected: Review rejected
 */
export const AppStoreStatusSchema = z.enum([
	"draft",
	"pending_verification",
	"pending_review",
	"approved",
	"rejected",
]);
export type AppStoreStatus = z.infer<typeof AppStoreStatusSchema>;

/**
 * Config version lifecycle status
 */
export const AppConfigVersionStatusSchema = z.enum([
	"draft",
	"published",
	"archived",
]);
export type AppConfigVersionStatus = z.infer<
	typeof AppConfigVersionStatusSchema
>;

/**
 * App metadata schema (stored as JSON)
 */
export const AppMetadataSchema = z
	.object({
		vertical: VerticalSchema.optional(),
		branding: AppBrandingSchema.nullable().optional(),
		brandingExtractedAt: z.string().optional(),
		socialLinks: z
			.object({
				twitter: z.string().optional(),
				linkedin: z.string().optional(),
				github: z.string().optional(),
				facebook: z.string().optional(),
				instagram: z.string().optional(),
				youtube: z.string().optional(),
				email: z.string().optional(),
			})
			.passthrough()
			.optional(),
		capabilities: AppCapabilitiesSchema.optional(),
		mcpConfig: McpConfigSchema.optional(),
		// Widget customization (passed via X-Tedix-App-Theme header)
		// Uses WidgetConfigSchema from ./widget.ts - import that file for the full type
		widgetConfig: z.record(z.string(), JsonValueSchema).optional(),
		// MCP tool customization
		contentToolConfig: ContentToolUIConfigSchema.optional(),
		contentConfig: ContentAIConfigSchema.optional(),
		blogConfig: BlogConfigSchema.optional(),
		// Public browser-facing origin/base URL. When set, every
		// SEO surface (canonical, og:url, sitemap, llms.txt, post .md mirror,
		// hreflang) emits this URL instead of the *.cms.tedix.dev origin so
		// authority accrues to the customer's domain. Keep this origin-only;
		// public path mounts belong in blogConfig.publicPathPrefix and native
		// Emdash collection urlPattern.
		publicSiteUrl: z.string().optional(),
		// Extraction workflow configuration (single source of truth)
		extractionConfig: ExtractionConfigExpandedSchema.optional(),
		itemImport: z
			.object({
				lastImportedAt: z.string().optional(),
				itemsImported: z.number().optional(),
				itemsSaved: z.number().optional(),
				method: z.string().optional(),
				vectorize: z
					.object({
						synced: z.number().optional(),
						failed: z.number().optional(),
					})
					.optional(),
			})
			.optional(),
	})
	.passthrough();
export type AppMetadata = z.infer<typeof AppMetadataSchema>;

/**
 * Patch-only metadata shape. A null connectionProviderId explicitly removes
 * the app-level Connection binding; persisted app metadata remains governed by
 * AppMetadataSchema and never stores the null sentinel.
 */
export const AppMetadataUpdateSchema = AppMetadataSchema.extend({
	mcpConfig: McpConfigSchema.extend({
		authMode: McpConfigSchema.shape.authMode.removeDefault(),
		capabilities: McpConfigSchema.shape.capabilities.removeDefault(),
		enforcePolicies: McpConfigSchema.shape.enforcePolicies.removeDefault(),
		connectionScope: McpConfigSchema.shape.connectionScope
			.unwrap()
			.removeDefault(),
	})
		.partial()
		.extend({
			connectionProviderId: z
				.string()
				.min(1)
				.nullable()
				.optional()
				.describe(
					"Patch lifecycle: omit to preserve the app-level Connection binding; null explicitly removes it and its inherited credential settings.",
				),
		})
		.optional()
		.describe(
			"Partial MCP configuration patch; omitted fields preserve their persisted values.",
		),
});

// =============================================================================
// APP ENTITY SCHEMAS
// =============================================================================

/**
 * Full App schema (response)
 */
export const AppSchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	name: z.string(),
	slug: z.string(),
	description: z.string().nullable(),
	primaryDomain: z.string().nullable(),
	logoUrl: z.string().nullable(),
	/** Logo from the base app or catalog entry when the app has none of its own. */
	inheritedLogoUrl: z.string().nullable().optional(),
	visibility: AppVisibilitySchema.nullable(),
	discoveryStatus: DiscoveryStatusSchema.nullable(),
	customMcpDomain: z.string().nullable(),
	openaiChallengeToken: z.string().nullable(),
	openaiAppId: z.string().nullable(),
	appStoreStatus: AppStoreStatusSchema.nullable(),
	activeConfigVersionId: z.uuid().nullable(),
	latestConfigVersion: z.number().int().nullable(),
	vertical: z.string().nullable().optional(),
	metadata: AppMetadataSchema.nullable(),
	extractedAt: z.string().nullable(),
	aiSearchSyncedAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type App = z.infer<typeof AppSchema>;

export const AppConfigVersionSchema = z.object({
	id: z.uuid(),
	appId: z.uuid(),
	version: z.number().int(),
	status: AppConfigVersionStatusSchema,
	config: JsonValueSchema,
	changeSummary: z.string().nullable(),
	publishedAt: z.string().nullable(),
	publishedBy: z.string().nullable(),
	activatedAt: z.string().nullable(),
	activatedBy: z.string().nullable(),
	createdBy: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type AppConfigVersion = z.infer<typeof AppConfigVersionSchema>;

/**
 * App list item schema (simplified for list views)
 */
export const AppListItemSchema = z.object({
	id: z.uuid(),
	name: z.string(),
	slug: z.string(),
	domain: z.string().nullable(),
	description: z.string().nullable(),
	logoUrl: z.string().nullable(),
	/** Logo from the base app or catalog entry when the app has none of its own. */
	inheritedLogoUrl: z.string().nullable().optional(),
	visibility: AppVisibilitySchema.nullable(),
	discoveryStatus: DiscoveryStatusSchema.nullable(),
	customMcpDomain: z.string().nullable(),
	appStoreStatus: AppStoreStatusSchema.nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type AppListItem = z.infer<typeof AppListItemSchema>;

// =============================================================================
// INPUT SCHEMAS
// =============================================================================

/**
 * Create app input schema
 */
export const CreateAppInputSchema = z.object({
	name: z.string().min(1, "Name is required").max(100),
	slug: z
		.string()
		.min(1)
		.max(100)
		.regex(
			SURFACE_SLUG_PATTERN,
			"Slug must be lowercase alphanumeric with hyphens, no leading/trailing hyphens",
		)
		.optional(),
	description: z.string().max(500).optional(),
	primaryDomain: z.string().max(253).optional(),
	logoUrl: z.url().optional(),
	visibility: AppVisibilitySchema.optional().default("private"),
	metadata: AppMetadataSchema.optional(),
});
export type CreateAppInput = z.infer<typeof CreateAppInputSchema>;

/**
 * Update app input schema
 */
export const UpdateAppInputSchema = z.object({
	openaiChallengeToken: z
		.string()
		.min(1)
		.max(4096)
		.regex(
			/^[!-~]+$/,
			"Challenge token must contain printable ASCII without whitespace",
		)
		.nullable()
		.optional(),
	name: z.string().min(1).max(100).optional(),
	slug: z
		.string()
		.min(1)
		.max(100)
		.regex(
			SURFACE_SLUG_PATTERN,
			"Slug must be lowercase alphanumeric with hyphens, no leading/trailing hyphens",
		)
		.optional(),
	description: z.string().max(500).nullable().optional(),
	primaryDomain: z.string().max(253).nullable().optional(),
	logoUrl: z.url().nullable().optional(),
	visibility: AppVisibilitySchema.optional(),
	metadata: AppMetadataUpdateSchema.optional(),
});
export type UpdateAppInput = z.infer<typeof UpdateAppInputSchema>;

export const CreateAppConfigVersionInputSchema = z.object({
	appId: z.uuid(),
	config: JsonValueSchema,
	changeSummary: z.string().max(1000).nullable().optional(),
	createdBy: z.string().nullable().optional(),
});
export type CreateAppConfigVersionInput = z.infer<
	typeof CreateAppConfigVersionInputSchema
>;

export const AppConfigVersionIdParamSchema = z.object({
	appId: z.uuid(),
	versionId: z.uuid(),
});
export type AppConfigVersionIdParam = z.infer<
	typeof AppConfigVersionIdParamSchema
>;

export const PublishAppConfigVersionInputSchema =
	AppConfigVersionIdParamSchema.extend({
		publishedBy: z.string().nullable().optional(),
	});
export type PublishAppConfigVersionInput = z.infer<
	typeof PublishAppConfigVersionInputSchema
>;

export const ActivateAppConfigVersionInputSchema =
	AppConfigVersionIdParamSchema.extend({
		activatedBy: z.string().nullable().optional(),
	});
export type ActivateAppConfigVersionInput = z.infer<
	typeof ActivateAppConfigVersionInputSchema
>;
