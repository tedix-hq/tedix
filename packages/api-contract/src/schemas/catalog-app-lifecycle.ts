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
import { SyncCatalogToolsToAppOutputSchema } from "@tedix/api-contract/schemas/catalog-tool-maintenance";
import * as z from "zod";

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
	movedInstalls: z
		.number()
		.int()
		.optional()
		.describe(
			"Installs and forks of the linked base app that move to the entry; on a dry run, how many would",
		),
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
	operatorDescription: z
		.string()
		.min(1)
		.max(2000)
		.nullable()
		.optional()
		.describe(
			"Shown to teams instead of `description`. Catalog syncs never overwrite it. Null clears it.",
		),
	unavailableReason: z
		.string()
		.min(1)
		.max(300)
		.nullable()
		.optional()
		.describe(
			"Why teams cannot add this app yet, in plain words. Shown until the app can be added. Null clears it.",
		),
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
	baseUrl: z.string().url().nullish(),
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
