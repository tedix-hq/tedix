import {
	CatalogSearchObservationSchema,
	SourceSchema,
} from "@tedix/api-contract/schemas/catalog";
import type { CatalogAppVariant } from "@tedix/api-contract/schemas/catalog-apps";
import { catalogAppDescription } from "@tedix/db/queries/catalog/catalog-content";
import { getCatalogAppBySlugWithRelations } from "@tedix/db/queries/catalog/list-with-relations";
import { catalogFeedKey } from "@tedix/db/queries/catalog/sync-logs";
import {
	type CatalogVendorVariantRow,
	listCatalogVendorVariants,
} from "@tedix/db/queries/catalog/vendor-variants";
import { catalogDetailCache } from "../../../lib/catalog-cache";
import { catalogSeoDescription } from "../../../lib/catalog-description";
import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { skipOutputValidation } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import { calculateCatalogInstallability } from "./catalog-installability";
import {
	normalizeMcpOutputSchema,
	normalizeMcpInputSchema,
} from "@tedix/api-contract/utils/normalize-tool-schema";
import {
	calculateCatalogQuality,
	calculateDiscoverability,
	publicCategories,
	publicCategory,
	publicLogoUrl,
	sanitizePublicText,
} from "./catalog-quality";
import {
	type BaseAppSummary,
	browseCatalogOs,
	listBaseAppsForCatalogApps,
} from "./policy-quality";

/** Installability states the catalog list hides behind a runnable sibling. */
const NON_RUNNABLE_INSTALLABILITY_STATES = new Set<string>([
	"listing_only",
	"service_connector",
	"needs_mcp_endpoint",
]);

async function mapCatalogVariants(
	db: Parameters<typeof listBaseAppsForCatalogApps>[0],
	rows: CatalogVendorVariantRow[],
): Promise<CatalogAppVariant[]> {
	if (rows.length === 0) return [];
	const baseApps = await listBaseAppsForCatalogApps(
		db,
		rows.map((row) => row.id),
	);
	const baseAppByCatalogId = new Map<string, BaseAppSummary>();
	for (const app of baseApps) {
		if (app.catalogAppId && !baseAppByCatalogId.has(app.catalogAppId)) {
			baseAppByCatalogId.set(app.catalogAppId, app);
		}
	}
	return rows.map((row) => {
		const parsedSource = SourceSchema.safeParse(row.primarySource);
		return {
			id: row.id,
			slug: row.slug,
			name: row.name,
			source: parsedSource.success ? parsedSource.data : null,
			installabilityState: calculateCatalogInstallability(
				row,
				baseAppByCatalogId.get(row.id),
			).state,
			mcpToolCount: row.mcpToolCount ?? 0,
		};
	});
}

/**
 * Get a single app by slug with full details and relations
 * GET /catalog/apps/{slug}
 */
export const getBySlugCatalog = browseCatalogOs.getBySlug
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;
		const cache = catalogDetailCache(context, slug);
		const hit = await cache?.match();
		if (hit) return hit;
		const feedKey = catalogFeedKey(context.env.CATALOG_FEED_NAME);
		const result = await getCatalogAppBySlugWithRelations(db, slug);
		if (!result || result.status === "SUPPRESSED") {
			return null;
		}
		const discoverability = calculateDiscoverability(result);
		const primaryListing =
			result.storeListings.find((listing) => listing.source === "official") ??
			result.storeListings.find((listing) => listing.source === "tedix") ??
			result.storeListings.find((listing) => listing.source === "chatgpt") ??
			result.storeListings.find((listing) => listing.source === "claude") ??
			result.storeListings[0] ??
			null;
		const quality = calculateCatalogQuality(result, primaryListing);
		const vendorVariants = await listCatalogVendorVariants(db, result)
			.then(async (rows) => ({
				rows,
				variants: await mapCatalogVariants(db, rows),
			}))
			.catch((error: unknown) => {
				console.warn("[Catalog Detail] Vendor variants unavailable", {
					event: "catalog.detail.variants_unavailable",
					exception: safeExceptionTopology(error),
				});
				return undefined;
			});
		const installability = calculateCatalogInstallability(
			result,
			result.baseApp,
		);
		const variantRows = vendorVariants?.rows ?? [];
		// Point a shadowed row (not addable beside an addable sibling,
		// non-runnable, or runnable with nothing discovered) at the sibling
		// explore shows instead.
		const addableSlug = vendorVariants?.variants.find(
			(variant) =>
				variant.installabilityState === "installable" && variant.slug,
		)?.slug;
		const inventory =
			(result.mcpToolCount ?? 0) +
			(result.mcpResourceCount ?? 0) +
			(result.mcpPromptCount ?? 0);
		const canonicalSlug = installability.installable
			? null
			: addableSlug
				? addableSlug
				: NON_RUNNABLE_INSTALLABILITY_STATES.has(installability.state)
					? (variantRows.find((variant) => variant.runnable && variant.slug)
							?.slug ?? null)
					: inventory === 0
						? (variantRows.find(
								(variant) => (variant.mcpToolCount ?? 0) > 0 && variant.slug,
							)?.slug ?? null)
						: /-\d+$/.test(result.slug ?? "")
							? (variantRows.find(
									(variant) =>
										(variant.mcpToolCount ?? 0) > 0 &&
										variant.slug &&
										!/-\d+$/.test(variant.slug),
								)?.slug ?? null)
							: null;

		// Map to detail schema with relations
		// Unpack JSON blob columns (systemHints, healthData, scores, mcpMetadata,
		// richContent, firstSeen) back into flat API response fields
		const detail = {
			// Identity
			id: result.id,
			slug: result.slug,
			name: result.name,
			description: sanitizePublicText(catalogAppDescription(result)),
			modelDescription: sanitizePublicText(result.modelDescription),
			// MCP Endpoint
			baseUrl: result.baseUrl,
			mcpEndpointNormalized: result.mcpEndpointNormalized,
			toolSource: result.toolSource ?? null,
			// Classification
			connectorType: result.connectorType,
			distributionChannel: result.distributionChannel,
			developerType: result.developerType,
			status: result.status,
			// Branding
			category: publicCategory(result.category),
			developer: result.developer,
			website: result.website,
			privacyPolicy: result.privacyPolicy,
			termsOfService: result.termsOfService,
			logoUrl: publicLogoUrl(result.logoUrl),
			svgLogo: null,
			logoUrlDark: publicLogoUrl(result.logoUrlDark),
			screenshots: result.screenshots ?? null,
			// Discovery
			keywordsForDiscovery: result.keywordsForDiscovery,
			keywordsForTriggering: result.keywordsForTriggering,
			// Capabilities
			hasWrites: result.hasWrites,
			hasInteractive: result.hasInteractive,
			hasFileSearch: result.hasFileSearch,
			hasDeepResearch: result.hasDeepResearch,
			hasSync: result.hasSync,
			authTypes: result.authTypes,
			// MCP Server Metadata (from mcpMetadata blob)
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
			// Health Status (from healthData blob, healthStatus stays top-level)
			healthStatus: result.healthStatus,
			healthLastCheckedAt: result.healthData?.lastCheckedAt ?? null,
			healthConnectTimeMs: result.healthData?.connectTimeMs ?? null,
			healthUptimePercent: result.healthData?.uptimePercent ?? null,
			healthErrorMessage: result.healthData?.errorMessage ?? null,
			// Listing content (from richContent blob)
			screenshotUrl: result.richContent?.screenshotUrl ?? null,
			// Feed text would repeat what the operator's description replaced.
			seoDescription: result.richContent?.operatorDescription
				? null
				: catalogSeoDescription(result),
			socialLinks: result.richContent?.socialLinks ?? null,
			examplePrompts: result.richContent?.examplePrompts ?? null,
			categories: publicCategories(result.categories),
			discoverability,
			quality,
			installability,
			...(vendorVariants && {
				variants: vendorVariants.variants,
				canonicalSlug,
			}),
			// Timestamps
			lastSyncedAt: result.lastSyncedAt,
			createdAt: result.createdAt,
			updatedAt: result.updatedAt,
			sourceCreatedAt: result.sourceCreatedAt,
			// Relations
			storeListings: result.storeListings.map(
				(listing: (typeof result.storeListings)[number]) => {
					const feed = listing.rawData?.[feedKey];
					const observation =
						listing.source === "chatgpt" &&
						feed &&
						typeof feed === "object" &&
						!Array.isArray(feed)
							? CatalogSearchObservationSchema.safeParse(feed.searchObservation)
									.data
							: undefined;
					return {
						...(observation && { searchObservation: observation }),
						id: listing.id,
						source: listing.source,
						sourceAppId: listing.sourceAppId,
						regions: listing.regions,
						storeUrl: listing.storeUrl,
						reviewStatus: listing.reviewStatus,
						authRequired: listing.authRequired,
						storeLogoUrl: publicLogoUrl(listing.storeLogoUrl),
						storeDescription: sanitizePublicText(listing.storeDescription),
						lastSyncedAt: listing.lastSyncedAt,
					};
				},
			),
			tools: result.tools.map((tool: (typeof result.tools)[number]) => ({
				id: tool.id,
				toolName: tool.toolName,
				title: tool.title,
				description: sanitizePublicText(tool.description),
				inputSchema: normalizeMcpInputSchema(tool.inputSchema),
				outputSchema: normalizeMcpOutputSchema(tool.outputSchema),
				icons: tool.icons,
				executionTaskSupport: tool.executionTaskSupport,
				annotations: tool.annotations,
				meta: tool.meta,
				signInRequired: readMcpToolSignInRequired(tool.meta),
				detectedAt: tool.detectedAt,
				lastSeenAt: tool.lastSeenAt,
				removedAt: tool.removedAt,
				// Test metrics
				lastTestedAt: tool.lastTestedAt ?? null,
				testSuccessRate: tool.testSuccessRate ?? null,
				avgLatencyMs: tool.avgLatencyMs ?? null,
				testCount: tool.testCount ?? null,
				// Example I/O from tests
				exampleInput: tool.exampleInput ?? null,
				exampleOutput: tool.exampleOutput ?? null,
			})),
			resources: result.resources.map((resource) => ({
				id: resource.id,
				uri: resource.uri,
				name: resource.name,
				title: resource.title,
				description: sanitizePublicText(resource.description),
				mimeType: resource.mimeType,
				icons: resource.icons,
				annotations: resource.annotations,
				meta: resource.meta,
				detectedAt: resource.detectedAt,
				lastSeenAt: resource.lastSeenAt,
				removedAt: resource.removedAt,
			})),
			resourceTemplates: result.resourceTemplates.map((template) => ({
				id: template.id,
				name: template.name,
				title: template.title,
				uriTemplate: template.uriTemplate,
				description: sanitizePublicText(template.description),
				mimeType: template.mimeType,
				icons: template.icons,
				annotations: template.annotations,
				meta: template.meta,
				detectedAt: template.detectedAt,
				lastSeenAt: template.lastSeenAt,
				removedAt: template.removedAt,
			})),
			prompts: result.prompts.map((prompt) => ({
				id: prompt.id,
				promptName: prompt.promptName,
				description: sanitizePublicText(prompt.description),
				arguments: prompt.arguments,
				detectedAt: prompt.detectedAt,
				lastSeenAt: prompt.lastSeenAt,
				removedAt: prompt.removedAt,
			})),
			skills: result.skills.map((skill) => ({
				id: skill.id,
				skillUri: skill.skillUri,
				frontmatter: skill.frontmatter,
				resources: skill.resources,
				detectedAt: skill.detectedAt,
				lastSeenAt: skill.lastSeenAt,
			})),
		};
		// Cache only complete details for apps in the public browse catalog.
		if (
			cache &&
			vendorVariants &&
			result.isDiscoverable &&
			result.status === "ENABLED" &&
			result.reviewStatus === "RELEASED" &&
			(result.developerType === "TRUSTED_PARTNER" ||
				result.developerType === "OAI" ||
				result.developerType === "THIRD_PARTY")
		) {
			cache.put(detail);
		}
		return detail;
	});

export const getBySlugRoute = skipOutputValidation(getBySlugCatalog);
