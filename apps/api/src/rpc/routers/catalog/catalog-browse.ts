import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import { listCatalogBrowsePage } from "@tedix/db/queries/catalog/browse-page";
import { getCatalogCategories } from "@tedix/db/queries/catalog/categories-stats";
import { catalogAppDescription } from "@tedix/db/queries/catalog/catalog-content";
import { semanticSearchCatalogApps } from "@tedix/db/queries/catalog/semantic-search";
import { createCatalogVectorClient } from "@tedix/db/vector/catalog";
import { CATALOG_SEARCH_MAX_RESULTS } from "@tedix/db/vector/catalog-search";
import { releaseOnExit } from "@tedix/worker-kit/rpc-lifetime";
import { catalogListCache } from "../../../lib/catalog-cache";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { skipOutputValidation } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import { calculateCatalogInstallability } from "./catalog-installability";
import {
	calculateCatalogQuality,
	publicCategory,
	publicLogoUrl,
	sanitizePublicText,
} from "./catalog-quality";
import { browseCatalogOs } from "./policy-quality";

function catalogSearchFailureReason(error: unknown, hasClient: boolean) {
	if (error instanceof Error) {
		if (
			error.name === "AiSearchNotFoundError" ||
			error.message.includes("ai_search_not_found")
		) {
			return "index_missing";
		}
		if (
			error.name === "TimeoutError" ||
			/\b(?:timed out|timeout)\b/i.test(error.message)
		) {
			return "timeout";
		}
		if (error.message.includes("max_num_results"))
			return "invalid_result_limit";
	}
	return hasClient ? "search_error" : "binding_error";
}

/**
 * List catalog apps with filtering and pagination
 * GET /catalog/apps
 */
export const listCatalog = browseCatalogOs.list
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const cache = catalogListCache(context, input);
		const cacheStartedAt = Date.now();
		const hit = await cache?.match();
		if (cache) {
			console.log("[Catalog Browse] cache", {
				hit: Boolean(hit),
				lookupMs: Date.now() - cacheStartedAt,
			});
		}
		if (hit) return hit;
		const { db } = context;
		const { limit, offset } = input;
		const normalizedSearch = input.search?.trim() ?? "";
		let semanticMatches: Array<{ id: string; score: number }> | undefined;
		let semanticSearchMs: number | undefined;
		if (normalizedSearch && offset < CATALOG_SEARCH_MAX_RESULTS) {
			const startedAt = Date.now();
			let vectorClient: ReturnType<typeof createCatalogVectorClient> = null;
			try {
				vectorClient = createCatalogVectorClient(context.env);
				if (vectorClient) {
					semanticMatches = await semanticSearchCatalogApps(
						vectorClient,
						normalizedSearch,
						{
							source: input.source,
							connectorType: input.connectorType,
							topK: Math.min(
								CATALOG_SEARCH_MAX_RESULTS,
								Math.max(40, offset + limit * 2),
							),
						},
					);
				} else {
					console.warn(
						"[Catalog Search] AI Search unavailable; using D1 (binding_missing)",
					);
				}
			} catch (error) {
				const reason = catalogSearchFailureReason(error, vectorClient !== null);
				console.warn(
					`[Catalog Search] AI Search unavailable; using D1 (${reason})`,
					{ exception: safeExceptionTopology(error) },
				);
			} finally {
				using _released = releaseOnExit(vectorClient);
				semanticSearchMs = Date.now() - startedAt;
			}
		}
		const dbStartedAt = Date.now();
		const { apps, total, roundTrips } = await listCatalogBrowsePage(db, {
			search: input.search,
			semanticMatches,
			category: input.category,
			connectorType: input.connectorType,
			developerType: input.developerType,
			hasInteractive: input.hasInteractive,
			hasWrites: input.hasWrites,
			healthStatus: input.healthStatus,
			installable: input.installable,
			noSignIn: input.noSignIn,
			region: input.region,
			source: input.source,
			tag: input.tag,
			sortBy: input.sortBy,
			sortDir: input.sortDir,
			limit,
			offset,
			hideShadowedVariants: !input.includeVariants,
		});
		console.info({
			event: "catalog_list_read",
			dbRoundTrips: roundTrips,
			dbWallMs: Date.now() - dbStartedAt,
		});
		if (normalizedSearch) {
			console.log("[Catalog Search] retrieval", {
				queryLength: normalizedSearch.length,
				semanticCandidates: semanticMatches?.length ?? 0,
				semanticSearchMs,
				resultCount: apps.length,
				total,
			});
		}

		// Map to list item schema (includes all fields for catalog grid)
		// Unpack JSON blob columns back into flat API response fields
		const appSummaries = apps.map((app) => {
			const { primaryListing, baseAppMetadata } = app;
			const quality = calculateCatalogQuality(app, primaryListing);
			const installability = calculateCatalogInstallability(
				app,
				baseAppMetadata == null ? null : { metadata: baseAppMetadata },
			);
			return {
				id: app.id,
				source: primaryListing?.source ?? null,
				sourceAppId: primaryListing?.sourceAppId ?? null,
				slug: app.slug ?? null,
				regions: primaryListing?.regions ?? null,
				name: app.name,
				description: sanitizePublicText(catalogAppDescription(app)),
				logoUrl: publicLogoUrl(app.logoUrl),
				svgLogo: null,
				category: publicCategory(app.category),
				developer: app.developer ?? null,
				website: app.website ?? null,
				connectorType: app.connectorType ?? null,
				developerType: app.developerType ?? null,
				hasWrites: Boolean(app.hasWrites),
				hasInteractive: Boolean(app.hasInteractive),
				hasFileSearch: Boolean(app.hasFileSearch),
				keywordsForTriggering: app.keywordsForTriggering ?? null,
				version: app.version ?? null,
				screenshotUrl: app.richContent?.screenshotUrl ?? null,
				healthStatus: app.healthStatus ?? null,
				noSignIn: app.authTypes?.length === 1 && app.authTypes[0] === "NONE",
				healthUptimePercent: app.healthData?.uptimePercent ?? null,
				mcpToolCount: app.mcpToolCount ?? null,
				sourceCreatedAt: app.sourceCreatedAt ?? null,
				lastSyncedAt: app.lastSyncedAt ?? null,
				toolSource: app.toolSource ?? null,
				quality,
				installability,
				createdAt: app.createdAt ?? null,
				updatedAt: app.updatedAt ?? null,
			};
		});
		const page = {
			apps: appSummaries,
			total,
			pagination: {
				limit,
				offset,
				hasMore: offset + limit < total,
			},
		};
		cache?.put(page);
		return page;
	});

/**
 * Get category counts
 * GET /catalog/categories
 */
export const getCategoriesCatalog = browseCatalogOs.getCategories
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => {
		const { db } = context;
		return withCachedCoreRead(context.env, db, "catalog.getCategories", (db) =>
			getCatalogCategories(db),
		);
	});

export const listRoute = skipOutputValidation(listCatalog);

export const getCategoriesRoute = skipOutputValidation(getCategoriesCatalog);
