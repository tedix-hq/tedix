import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	deleteCatalogApp,
	getCatalogAppById,
	updateCatalogApp,
	updateCatalogStoreListing,
} from "@tedix/db/queries/catalog/get-app";
import { catalogAppDescription } from "@tedix/db/queries/catalog/catalog-content";
import { getCatalogAppBySlugWithRelations } from "@tedix/db/queries/catalog/list-with-relations";
import {
	hashMcpEndpoint,
	normalizeMcpEndpoint,
} from "@tedix/db/queries/catalog/endpoint-normalization";
import {
	MergeCatalogAppsError,
	mergeCatalogApps,
} from "@tedix/db/queries/catalog/merge";
import {
	applyCatalogPlainSlugReassignment,
	planCatalogPlainSlugReassignment,
} from "@tedix/db/queries/catalog/vendor-siblings";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import {
	createCatalogVectorClient,
	deleteCatalogApp as deleteCatalogSearchItem,
} from "@tedix/db/vector/catalog";
import { releaseOnExit } from "@tedix/worker-kit/rpc-lifetime";
import { calculateCatalogInstallability } from "./catalog-installability";
import {
	calculateCatalogQuality,
	calculateDiscoverability,
	publicCategories,
	publicCategory,
	publicLogoUrl,
	sanitizePublicText,
} from "./catalog-quality";
import { fleetCatalogOs } from "./policy-quality";
import {
	normalizeMcpOutputSchema,
	normalizeMcpInputSchema,
} from "@tedix/api-contract/utils/normalize-tool-schema";

export const updateCatalogAppProcedure = fleetCatalogOs.updateApp
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		const { id, ...fields } = input;
		const updateData: Record<string, unknown> = {};
		if (fields.slug !== undefined) updateData.slug = fields.slug;
		if (fields.name !== undefined) updateData.name = fields.name;
		if (fields.description !== undefined)
			updateData.description = fields.description;
		if (fields.modelDescription !== undefined)
			updateData.modelDescription = fields.modelDescription;
		if (fields.seoDescription !== undefined)
			updateData.seoDescription = fields.seoDescription;
		if (fields.status !== undefined) updateData.status = fields.status;
		if (fields.category !== undefined) updateData.category = fields.category;
		if (fields.developer !== undefined) updateData.developer = fields.developer;
		if (fields.website !== undefined) updateData.website = fields.website;
		if (fields.privacyPolicy !== undefined)
			updateData.privacyPolicy = fields.privacyPolicy;
		if (fields.termsOfService !== undefined)
			updateData.termsOfService = fields.termsOfService;
		if (fields.logoUrl !== undefined) updateData.logoUrl = fields.logoUrl;
		if (fields.logoUrlDark !== undefined)
			updateData.logoUrlDark = fields.logoUrlDark;
		if (fields.connectorType !== undefined)
			updateData.connectorType = fields.connectorType;
		if (fields.developerType !== undefined)
			updateData.developerType = fields.developerType;
		if (fields.keywordsForDiscovery !== undefined)
			updateData.keywordsForDiscovery = fields.keywordsForDiscovery;
		if (fields.keywordsForTriggering !== undefined)
			updateData.keywordsForTriggering = fields.keywordsForTriggering;
		if (fields.isDiscoverable !== undefined)
			updateData.isDiscoverable = fields.isDiscoverable;
		if (fields.toolSource !== undefined)
			updateData.toolSource = fields.toolSource;
		if (fields.authTypes !== undefined) updateData.authTypes = fields.authTypes;
		if (fields.baseUrl !== undefined) {
			updateData.baseUrl = fields.baseUrl;
			const normalized = normalizeMcpEndpoint(fields.baseUrl);
			updateData.mcpEndpointNormalized = normalized;
			updateData.mcpEndpointHash = normalized
				? await hashMcpEndpoint(normalized)
				: null;
		}
		if (fields.scanConnectionId !== undefined)
			updateData.scanConnectionId = fields.scanConnectionId;
		if (fields.scanOrganizationId !== undefined)
			updateData.scanOrganizationId = fields.scanOrganizationId;
		if (fields.scanConnectionHeader !== undefined)
			updateData.scanConnectionHeader = fields.scanConnectionHeader;
		if (fields.scanConnectionTemplate !== undefined)
			updateData.scanConnectionTemplate = fields.scanConnectionTemplate;
		if (
			fields.examplePrompts !== undefined ||
			fields.operatorDescription !== undefined ||
			fields.unavailableReason !== undefined
		) {
			const { getCatalogAppById } =
				await import("@tedix/db/queries/catalog/get-app");
			const existing = await getCatalogAppById(db, id);
			const richContent =
				(existing?.richContent as Record<string, unknown>) ?? {};
			updateData.richContent = {
				...richContent,
				...(fields.examplePrompts !== undefined && {
					examplePrompts: fields.examplePrompts.map((p) => ({
						raw: p,
						cleanPrompt: p,
						appMention: "",
					})),
				}),
				...(fields.operatorDescription !== undefined && {
					operatorDescription: fields.operatorDescription,
				}),
				...(fields.unavailableReason !== undefined && {
					unavailableReason: fields.unavailableReason,
				}),
			};
		}
		if (Object.keys(updateData).length === 0) {
			throw createError(ErrorCodes.BAD_REQUEST, "No fields to update");
		}
		const updated = await updateCatalogApp(db, id, updateData);
		if (!updated) {
			throw createError(ErrorCodes.NOT_FOUND, `Catalog app ${id} not found`);
		}
		if (updated.status === "SUPPRESSED") {
			// The search index holds the listing text; the index sync only
			// re-adds enabled rows, so one delete keeps it out.
			const vectorClient = createCatalogVectorClient(context.env);
			using _released = releaseOnExit(vectorClient);
			if (vectorClient) await deleteCatalogSearchItem(vectorClient, id);
			return null;
		}
		if (!updated.slug) return null;
		const result = await getCatalogAppBySlugWithRelations(db, updated.slug);
		if (!result) return null;
		const primaryListing =
			result.storeListings.find((listing) => listing.source === "official") ??
			result.storeListings.find((listing) => listing.source === "tedix") ??
			result.storeListings.find((listing) => listing.source === "chatgpt") ??
			result.storeListings.find((listing) => listing.source === "claude") ??
			result.storeListings[0] ??
			null;
		return {
			id: result.id,
			slug: result.slug,
			name: result.name,
			description: sanitizePublicText(catalogAppDescription(result)),
			modelDescription: sanitizePublicText(result.modelDescription),
			baseUrl: result.baseUrl,
			mcpEndpointNormalized: result.mcpEndpointNormalized,
			toolSource: result.toolSource ?? null,
			connectorType: result.connectorType,
			distributionChannel: result.distributionChannel,
			developerType: result.developerType,
			status: result.status,
			category: publicCategory(result.category),
			developer: result.developer,
			website: result.website,
			privacyPolicy: result.privacyPolicy,
			termsOfService: result.termsOfService,
			logoUrl: publicLogoUrl(result.logoUrl),
			svgLogo: null,
			logoUrlDark: publicLogoUrl(result.logoUrlDark),
			screenshots: result.screenshots ?? null,
			keywordsForDiscovery: result.keywordsForDiscovery,
			keywordsForTriggering: result.keywordsForTriggering,
			hasWrites: result.hasWrites,
			hasInteractive: result.hasInteractive,
			hasFileSearch: result.hasFileSearch,
			hasDeepResearch: result.hasDeepResearch,
			hasSync: result.hasSync,
			authTypes: result.authTypes,
			mcpServerName: result.mcpMetadata?.serverName ?? null,
			mcpServerVersion: result.mcpMetadata?.serverVersion ?? null,
			mcpToolCount: result.mcpToolCount,
			mcpSignInRequiredToolCount: result.tools.filter(
				(tool) => readMcpToolSignInRequired(tool.meta) === true,
			).length,
			mcpResourceCount: result.mcpResourceCount,
			mcpPromptCount: result.mcpPromptCount,
			mcpLastScannedAt:
				result.mcpMetadata?.lastScannedAt ??
				result.healthData?.lastCheckedAt ??
				null,
			mcpInstructions: result.mcpMetadata?.instructions ?? null,
			healthStatus: result.healthStatus,
			healthLastCheckedAt: result.healthData?.lastCheckedAt ?? null,
			healthConnectTimeMs: result.healthData?.connectTimeMs ?? null,
			healthUptimePercent: result.healthData?.uptimePercent ?? null,
			healthErrorMessage: result.healthData?.errorMessage ?? null,
			screenshotUrl: result.richContent?.screenshotUrl ?? null,
			seoDescription: sanitizePublicText(result.seoDescription),
			socialLinks: result.richContent?.socialLinks ?? null,
			examplePrompts: result.richContent?.examplePrompts ?? null,
			categories: publicCategories(result.categories),
			discoverability: calculateDiscoverability(result),
			quality: calculateCatalogQuality(result, primaryListing),
			installability: calculateCatalogInstallability(result, result.baseApp),
			lastSyncedAt: result.lastSyncedAt,
			createdAt: result.createdAt,
			updatedAt: result.updatedAt,
			sourceCreatedAt: result.sourceCreatedAt,
			storeListings: result.storeListings.map(
				(l: (typeof result.storeListings)[number]) => ({
					id: l.id,
					source: l.source,
					sourceAppId: l.sourceAppId,
					regions: l.regions,
					storeUrl: l.storeUrl,
					reviewStatus: l.reviewStatus,
					authRequired: l.authRequired,
					storeLogoUrl: publicLogoUrl(l.storeLogoUrl),
					storeDescription: sanitizePublicText(l.storeDescription),
					lastSyncedAt: l.lastSyncedAt,
				}),
			),
			tools: result.tools.map((t: (typeof result.tools)[number]) => ({
				id: t.id,
				toolName: t.toolName,
				title: t.title,
				description: sanitizePublicText(t.description),
				inputSchema: normalizeMcpInputSchema(t.inputSchema),
				outputSchema: normalizeMcpOutputSchema(t.outputSchema),
				icons: t.icons,
				executionTaskSupport: t.executionTaskSupport,
				annotations: t.annotations,
				meta: t.meta,
				signInRequired: readMcpToolSignInRequired(t.meta),
				detectedAt: t.detectedAt,
				lastSeenAt: t.lastSeenAt,
				removedAt: t.removedAt,
				lastTestedAt: t.lastTestedAt ?? null,
				testSuccessRate: t.testSuccessRate ?? null,
				avgLatencyMs: t.avgLatencyMs ?? null,
				testCount: t.testCount ?? null,
				exampleInput: t.exampleInput ?? null,
				exampleOutput: t.exampleOutput ?? null,
			})),
		};
	});

export const updateCatalogStoreListingProcedure =
	fleetCatalogOs.updateStoreListing
		.use(AUTHZ.catalogWrite)
		.handler(async ({ input, context }) => {
			requireCatalogOperatorAccess(context);
			const { db } = context;
			const { id, ...fields } = input;
			const updateData: Parameters<typeof updateCatalogStoreListing>[2] = {};
			if (fields.source !== undefined) updateData.source = fields.source;
			if (fields.sourceAppId !== undefined)
				updateData.sourceAppId = fields.sourceAppId;
			if (fields.regions !== undefined) updateData.regions = fields.regions;
			if (fields.storeUrl !== undefined) updateData.storeUrl = fields.storeUrl;
			if (fields.reviewStatus !== undefined)
				updateData.reviewStatus = fields.reviewStatus;
			if (fields.authRequired !== undefined)
				updateData.authRequired = fields.authRequired ?? false;
			if (fields.storeLogoUrl !== undefined)
				updateData.storeLogoUrl = fields.storeLogoUrl;
			if (fields.storeDescription !== undefined)
				updateData.storeDescription = fields.storeDescription;
			if (fields.popularityScore !== undefined)
				updateData.popularityScore = fields.popularityScore;
			if (fields.trendingScore !== undefined)
				updateData.trendingScore = fields.trendingScore;
			if (fields.rank !== undefined) updateData.rank = fields.rank;
			if (fields.worksWith !== undefined)
				updateData.worksWith = fields.worksWith;
			if (fields.lastSyncedAt !== undefined)
				updateData.lastSyncedAt = fields.lastSyncedAt;
			if (Object.keys(updateData).length === 0) {
				throw createError(ErrorCodes.BAD_REQUEST, "No fields to update");
			}
			const updated = await updateCatalogStoreListing(db, id, updateData);
			if (!updated) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					`Catalog store listing ${id} not found`,
				);
			}
			return {
				id: updated.id,
				source: updated.source,
				sourceAppId: updated.sourceAppId,
				regions: updated.regions,
				storeUrl: updated.storeUrl,
				reviewStatus: updated.reviewStatus,
				authRequired: updated.authRequired,
				storeLogoUrl: publicLogoUrl(updated.storeLogoUrl),
				storeDescription: sanitizePublicText(updated.storeDescription),
				lastSyncedAt: updated.lastSyncedAt,
			};
		});

export const deleteCatalogAppProcedure = fleetCatalogOs.deleteApp
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		const result = await deleteCatalogApp(db, input.id);
		if (!result.deleted) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Catalog app ${input.id} not found`,
			);
		}
		const vectorClient = createCatalogVectorClient(context.env);
		using _released = releaseOnExit(vectorClient);
		if (vectorClient) await deleteCatalogSearchItem(vectorClient, input.id);

		return {
			success: true,
			id: input.id,
			name: result.name,
		};
	});

export const mergeCatalogAppsProcedure = fleetCatalogOs.mergeApps
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		try {
			return await mergeCatalogApps(db, {
				fromCatalogAppId: input.fromCatalogAppId,
				intoCatalogAppId: input.intoCatalogAppId,
				dryRun: input.dryRun,
			});
		} catch (error) {
			if (error instanceof MergeCatalogAppsError) {
				throw createError(ErrorCodes[error.code], error.message);
			}
			throw error;
		}
	});

/**
 * Give a plain vendor slug to the best-ranked same-vendor catalog row.
 * `app_catalog` is global and its slug is inherited by every base app,
 * connection provider and Code Mode namespace, so this is a platform decision.
 */
export const reassignCatalogPlainSlugProcedure =
	fleetCatalogOs.reassignPlainSlug
		.use(AUTHZ.catalogWrite)
		.handler(async ({ input, context }) => {
			requireCatalogOperatorAccess(context);
			if (!isPlatformPrincipal(context)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Reassigning a catalog slug requires platform-admin authority",
				);
			}
			const { db } = context;
			const plan = await planCatalogPlainSlugReassignment(db, {
				slug: input.slug,
				classifyInstallability: (app, baseApp) =>
					calculateCatalogInstallability(app, baseApp).state,
			});
			if (!plan) {
				throw createError(ErrorCodes.NOT_FOUND, "Catalog app not found");
			}
			const apply = !input.dryRun && plan.action === "reassign";
			if (apply) await applyCatalogPlainSlugReassignment(db, plan);
			return { ...plan, dryRun: input.dryRun, applied: apply };
		});
