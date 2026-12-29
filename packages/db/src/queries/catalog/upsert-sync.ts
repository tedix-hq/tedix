import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { eq } from "drizzle-orm";
import type {
	CatalogApp,
	CatalogStoreListing,
	Category,
	NewCatalogApp,
} from "../../schema/catalog";
import { catalogNow } from "./clock";
import { recordCatalogChange } from "./change-tracking";
import {
	getCanonicalCatalogAppForConnector,
	getCatalogAppByMcpEndpointHash,
	hashMcpEndpoint,
	isTemplatedMcpEndpoint,
	normalizeMcpEndpoint,
} from "./endpoint-normalization";
import { assignUniqueCatalogAppSlug, getCatalogAppById } from "./get-app";
import { isLookalikeCatalogName } from "./lookalike-names";
import {
	getCatalogStoreListingBySourceId,
	upsertCatalogStoreListing,
} from "./store-listings";
import type { SyncCatalogAppInput, SyncCatalogAppOptions } from "./sync-input";
import { catalogFeedKey, SNAPSHOT_FEED_MARKER } from "./sync-logs";
import { updateCatalogAppFromStore } from "./sync-update-existing";
import type { DbClient as Database } from "../../client";
import { normalizeRichContent, toISODate } from "./catalog-content";
import { appCatalog } from "../../schema-pg/tables/access";

/**
 * Sync a catalog app from a store source
 *
 * Deduplication strategy:
 * - For MCP apps with a concrete endpoint: deduplicate by normalized endpoint hash
 * - Without one (no URL, a `{url}` template, or a non-MCP connector): attach to
 *   the same-vendor row when exactly one exists, else create a new entry
 *
 * Returns the catalog app and whether it was newly created
 */
export async function syncCatalogAppFromStore(
	db: Database,
	input: SyncCatalogAppInput,
	options: SyncCatalogAppOptions = {},
): Promise<{
	app: CatalogApp;
	created: boolean;
	storeListing: CatalogStoreListing;
} | null> {
	const now = new Date().toISOString();
	const allowCreate = options.allowCreate ?? true;
	const feedKey =
		options.feedKey === undefined ? null : catalogFeedKey(options.feedKey);
	const fromFeed = (rawData: Record<string, JsonValue> | null | undefined) =>
		feedKey !== null && rawData?.[SNAPSHOT_FEED_MARKER] === feedKey;

	// The catalog feed coalesces listings from multiple platforms into one
	// row; its Claude entries are keyed by the Claude directory ID.
	const feed = feedKey === null ? undefined : input.rawData?.[feedKey];
	if (
		input.source === "claude" &&
		fromFeed(input.rawData) &&
		feed &&
		typeof feed === "object" &&
		!Array.isArray(feed) &&
		typeof feed.id === "string" &&
		feed.id !== input.sourceAppId &&
		feed.directoryId === input.sourceAppId
	) {
		const native = await getCatalogStoreListingBySourceId(
			db,
			"claude",
			input.sourceAppId,
		);
		if (native) {
			const app = await getCatalogAppById(db, native.catalogAppId);
			if (!app || app.status === "SUPPRESSED") return null;
			// A direct registry listing keeps its original metadata and owner.
			if (!fromFeed(native.rawData))
				return { app, storeListing: native, created: false };
		}
	}

	// Compute endpoint normalization for MCP apps
	let mcpEndpointNormalized: string | null = null;
	let mcpEndpointHash: string | null = null;

	const shouldDedupByEndpoint = input.connectorType === "MCP";

	if (shouldDedupByEndpoint && input.baseUrl) {
		mcpEndpointNormalized = normalizeMcpEndpoint(input.baseUrl);
		if (mcpEndpointNormalized) {
			mcpEndpointHash = await hashMcpEndpoint(mcpEndpointNormalized);
		}
	}

	// Find existing app by endpoint hash (for MCP) or create new
	let existingApp: CatalogApp | null = null;
	let created = false;

	if (shouldDedupByEndpoint && mcpEndpointHash) {
		// MCP app: deduplicate by endpoint
		existingApp = await getCatalogAppByMcpEndpointHash(db, mcpEndpointHash);
	}

	if (!existingApp) {
		const existingListing = await getCatalogStoreListingBySourceId(
			db,
			input.source,
			input.sourceAppId,
		);
		if (existingListing) {
			existingApp = await getCatalogAppById(db, existingListing.catalogAppId);
		}
	}

	if (options.definitionImport) {
		existingApp ??= await getCatalogAppById(db, input.sourceAppId);
		if (
			input.baseUrl ||
			(existingApp &&
				(existingApp.id !== input.sourceAppId ||
					existingApp.rawData?.definitionImport !== true ||
					existingApp.baseUrl ||
					existingApp.mcpEndpointNormalized ||
					existingApp.mcpEndpointHash))
		) {
			return null;
		}
	}

	// Vendor-identity canonicalization. Any input with no dedup-able endpoint —
	// a store-brokered SERVICE connector, an MCP row whose store hides the URL
	// (first-party ChatGPT connectors), or a directory entry whose URL is a
	// `{url}` template — cannot be matched by endpoint hash, so without this it
	// spawns a standalone duplicate row (this is how `github-3` was minted beside
	// the official `github`). Fold it onto the existing row for the same vendor
	// (registrable domain + exact name) and attach it as a store-listing facet.
	// A template input first looks for a same-vendor template row (the same
	// user-supplied-server listing seen again), then for the runnable row.
	// Attach-only: we do NOT overwrite the canonical row's core fields
	// (endpoint, connectorType, distribution channel) with the listing's thin
	// metadata. Inputs with a concrete endpoint never take this path, so
	// per-store endpoint variants of one vendor stay separate rows.
	let attachOnly = false;
	if (
		!existingApp &&
		!mcpEndpointHash &&
		!options.definitionImport &&
		!options.tenantOpenApiCatalogId
	) {
		const vendor = { website: input.website, name: input.name };
		const canonical =
			(isTemplatedMcpEndpoint(input.baseUrl)
				? await getCanonicalCatalogAppForConnector(db, {
						...vendor,
						templateEndpoint: true,
					})
				: null) ?? (await getCanonicalCatalogAppForConnector(db, vendor));
		if (canonical) {
			existingApp = canonical;
			attachOnly = true;
		}
	}

	// A removal request suppressed this entry: never refresh or republish it.
	if (existingApp?.status === "SUPPRESSED") {
		return null;
	}

	let catalogApp: CatalogApp;

	if (existingApp && attachOnly) {
		// Canonicalized brokered connector: keep the canonical row intact and only
		// record that it was seen again in this source. The store listing (added
		// below) carries the per-source connector evidence.
		catalogApp = existingApp;
		await db
			.update(appCatalog)
			.set({ lastSyncedAt: now, updatedAt: catalogNow() })
			.where(eq(appCatalog.id, existingApp.id));
	} else if (existingApp) {
		await updateCatalogAppFromStore(db, existingApp, input, {
			now,
			assetBaseUrl: options.assetBaseUrl,
			isFeedSnapshot: fromFeed(input.rawData),
			mcpEndpointNormalized,
			mcpEndpointHash,
		});

		catalogApp = existingApp;
	} else {
		if (!allowCreate) {
			return null;
		}
		const insertCategory =
			input.category ?? (input.categories?.[0] as Category | undefined) ?? null;
		const id = options.definitionImport
			? input.sourceAppId
			: (options.tenantOpenApiCatalogId ?? crypto.randomUUID());

		const insert = db.insert(appCatalog).values({
			id,
			name: input.name,
			description: input.description,
			modelDescription: input.modelDescription,
			baseUrl: input.baseUrl,
			mcpEndpointNormalized,
			mcpEndpointHash,
			connectorType: input.connectorType,
			distributionChannel: input.distributionChannel,
			developerType: input.developerType,
			status: (input.status ?? "ENABLED") as NewCatalogApp["status"],
			category: insertCategory,
			developer: input.developer,
			website: input.website,
			privacyPolicy: input.privacyPolicy,
			termsOfService: input.termsOfService,
			logoUrl: input.logoUrl,
			logoUrlDark: input.logoUrlDark,
			service: input.service ?? null,
			documentationUrl: input.documentationUrl ?? null,
			supportUrl: input.supportUrl ?? null,
			version: input.version ?? null,
			versionId: input.versionId ?? null,
			versionNotes: input.versionNotes ?? null,
			seoDescription: input.seoDescription ?? null,
			screenshots: input.screenshots ?? null,
			categories: input.categories ?? null,
			subCategories: input.subCategories ?? null,
			reviewStatus: input.reviewStatus ?? null,
			supportsFullActions: input.supportsFullActions ?? null,
			scores: {
				...input.scores,
				implementsRetrievable: input.scores?.implementsRetrievable ?? null,
				retrievableReason: input.scores?.retrievableReason ?? null,
			},
			safetyStatus: input.safetyStatus ?? null,
			sourceCreatedAt: toISODate(input.sourceCreatedAt),
			hasWrites: input.hasWrites ?? false,
			hasInteractive: input.hasInteractive ?? false,
			hasFileSearch: input.hasFileSearch ?? false,
			hasDeepResearch: input.hasDeepResearch ?? false,
			hasSync: input.hasSync ?? false,
			// A name posing as another vendor via lookalike letters stays out of
			// browsing until reviewed.
			isDiscoverable: isLookalikeCatalogName(input.name)
				? false
				: (input.isDiscoverable ?? true),
			keywordsForDiscovery: input.keywordsForDiscovery ?? null,
			keywordsForTriggering: input.keywordsForTriggering ?? null,
			systemHints: {
				...input.systemHints,
				tierLevel: input.systemHints?.tierLevel ?? null,
				isDangerous: input.systemHints?.isDangerous ?? null,
				badgeText: input.systemHints?.badgeText ?? null,
				estimatedDurationSeconds:
					input.systemHints?.estimatedDurationSeconds ?? null,
				isFeatured: input.systemHints?.isFeatured ?? false,
				svgLogo: input.systemHints?.svgLogo ?? null,
				keywordInvocations: input.systemHints?.keywordInvocations ?? null,
				actionLabel: input.systemHints?.actionLabel ?? null,
				shortLabel: input.systemHints?.shortLabel ?? null,
				suggestedPromptTheme: input.systemHints?.suggestedPromptTheme ?? null,
				allowInTemporaryChat: input.systemHints?.allowInTemporaryChat ?? null,
				persistBetweenMessages:
					input.systemHints?.persistBetweenMessages ?? null,
			},
			authTypes: input.authTypes,
			// Rich content JSON
			richContent: normalizeRichContent(input.richContent),
			rawData: input.rawData ?? null,
			mcpMetadata: input.mcpMetadata,
			healthStatus: "unknown",
			lastSyncedAt: now,
			// First-seen tracking (JSON blob)
			firstSeen: {
				at: now,
				releasedAt: input.reviewStatus === "RELEASED" ? now : null,
				inDirectoryAt: input.seenInDirectory ? now : null,
			},
			// Per-store data lives in app_catalog_store_listings (upserted below)
		});

		if (options.definitionImport) {
			const rows = await insert
				.onConflictDoNothing({ target: appCatalog.id })
				.returning({ id: appCatalog.id });
			if (rows.length === 0) {
				return syncCatalogAppFromStore(db, input, {
					...options,
					allowCreate: false,
				});
			}
		} else {
			await insert;
		}

		await assignUniqueCatalogAppSlug(db, id, input.name, {
			storeSourceId: input.sourceAppId,
			baseUrl: input.baseUrl,
			website: input.website,
		});

		catalogApp = (await getCatalogAppById(db, id))!;
		created = true;

		// Record "added" change for new apps
		await recordCatalogChange(db, {
			id: crypto.randomUUID(),
			catalogAppId: catalogApp.id,
			changeType: "added",
			detectedAt: new Date().toISOString(),
		});
	}

	if (options.definitionImport && !catalogApp.slug) {
		const slug = await assignUniqueCatalogAppSlug(
			db,
			catalogApp.id,
			input.name,
			{
				storeSourceId: input.sourceAppId,
				website: input.website,
			},
		);
		catalogApp = { ...catalogApp, slug };
	}

	// Normalize store listing for this source to avoid unique conflicts
	const existingListing = await getCatalogStoreListingBySourceId(
		db,
		input.source,
		input.sourceAppId,
	);

	// Always upsert the store listing
	const storeListing = await upsertCatalogStoreListing(db, {
		id: existingListing?.id ?? crypto.randomUUID(),
		catalogAppId: catalogApp.id,
		source: input.source,
		sourceAppId: input.sourceAppId,
		regions: input.regions,
		storeUrl: input.storeUrl,
		reviewStatus: input.reviewStatus,
		authRequired: input.authRequired ?? false,
		storeLogoUrl: input.logoUrl,
		storeDescription: input.description,
		popularityScore: input.popularityScore ?? null,
		trendingScore: input.trendingScore ?? null,
		rank: input.rank ?? null,
		worksWith: input.worksWith ?? null,
		lastSyncedAt: now,
		rawData: input.rawData,
	});

	return { app: catalogApp, created, storeListing };
}
