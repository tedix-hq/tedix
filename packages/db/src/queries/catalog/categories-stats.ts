/**
 * App Catalog Queries — Categories and stats.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import { mergeCatalogCategoryCounts } from "@tedix/api-contract/utils/catalog-categories";
import { and, count, desc, eq, gt, or, sql, type SQL } from "drizzle-orm";
import { appCatalog } from "../../schema-pg/tables/access";
import {
	appCatalogBrowseTotals,
	appCatalogCategoryTotals,
	appCatalogStoreListings,
} from "../../schema-pg/tables/app-catalog";
import type { DbClient as Database } from "../../client";

/** The exact cohort exposed by unauthenticated catalog list endpoints. */
function publicCatalogCondition(): SQL | undefined {
	return and(
		eq(appCatalog.isDiscoverable, true),
		eq(appCatalog.status, "ENABLED"),
		eq(appCatalog.reviewStatus, "RELEASED"),
		or(
			eq(appCatalog.developerType, "TRUSTED_PARTNER"),
			eq(appCatalog.developerType, "OAI"),
			eq(appCatalog.developerType, "THIRD_PARTY"),
		),
	);
}

// =============================================================================
// CATEGORIES AND STATS
// =============================================================================

/**
 * Get category counts (excluding untrusted)
 */
export async function getCatalogCategories(
	db: Database,
): Promise<{ name: string; label: string; count: number }[]> {
	const result = await db
		.select({
			name: appCatalogCategoryTotals.category,
			count: appCatalogCategoryTotals.total,
		})
		.from(appCatalogCategoryTotals)
		.where(gt(appCatalogCategoryTotals.total, 0))
		.orderBy(desc(appCatalogCategoryTotals.total));

	return mergeCatalogCategoryCounts(result);
}

/**
 * Get sync status (last sync time and app count)
 */
export async function getCatalogSyncStatus(db: Database): Promise<{
	lastSyncedAt: string | null;
	appsCount: number;
	syncSource: string | null;
}> {
	const [latestApp, appsCount] = await Promise.all([
		// Get the most recent sync time
		db
			.select({
				lastSyncedAt: appCatalog.lastSyncedAt,
				syncSource: appCatalog.syncSource,
			})
			.from(appCatalog)
			.orderBy(desc(appCatalog.lastSyncedAt))
			.limit(1),
		// Get total count
		db.$count(appCatalog),
	]);

	return {
		lastSyncedAt: latestApp[0]?.lastSyncedAt ?? null,
		appsCount,
		syncSource: latestApp[0]?.syncSource ?? null,
	};
}

/**
 * Get directory stats (total, MCP count, capability counts)
 */
export async function getCatalogStats(db: Database): Promise<{
	total: number;
	mcp: number;
	withInteractive: number;
	withWrites: number;
	sourceBreakdown: { source: string; count: number }[];
}> {
	const [totals, capabilities, sources] = await db.batch([
		db
			.select({ count: appCatalogBrowseTotals.total })
			.from(appCatalogBrowseTotals)
			.where(eq(appCatalogBrowseTotals.id, "public")),
		db
			.select({
				mcp: sql<number>`count(*) filter (where ${eq(appCatalog.connectorType, "MCP")})`.as(
					"mcp",
				),
				withInteractive:
					sql<number>`count(*) filter (where ${eq(appCatalog.hasInteractive, true)})`.as(
						"with_interactive",
					),
				withWrites:
					sql<number>`count(*) filter (where ${eq(appCatalog.hasWrites, true)})`.as(
						"with_writes",
					),
			})
			.from(appCatalog)
			.where(publicCatalogCondition()),
		db
			.select({ source: appCatalogStoreListings.source, count: count() })
			.from(appCatalogStoreListings)
			.innerJoin(
				appCatalog,
				eq(appCatalogStoreListings.catalogAppId, appCatalog.id),
			)
			.where(publicCatalogCondition())
			.groupBy(appCatalogStoreListings.source),
	]);

	if (!totals[0]) {
		throw new Error("Catalog browse totals migration is missing");
	}

	return {
		total: Number(totals[0].count),
		mcp: Number(capabilities[0]?.mcp ?? 0),
		withInteractive: Number(capabilities[0]?.withInteractive ?? 0),
		withWrites: Number(capabilities[0]?.withWrites ?? 0),
		sourceBreakdown: sources
			.map(({ source, count }) => ({ source, count: Number(count) }))
			.sort((a, b) => (a.source < b.source ? -1 : 1)),
	};
}

/** Compare trigger-maintained totals in one batch snapshot; never hide drift. */
export async function checkCatalogBrowseTotals(db: Database) {
	const [expected, stored] = await db.batch([
		db
			.select({
				total: count(),
				exploreTotal: sql<number>`coalesce(sum(case when ${appCatalog.exploreShadowed} = false then 1 else 0 end), 0)`,
			})
			.from(appCatalog)
			.where(publicCatalogCondition()),
		db
			.select({
				total: appCatalogBrowseTotals.total,
				exploreTotal: appCatalogBrowseTotals.exploreTotal,
			})
			.from(appCatalogBrowseTotals)
			.where(eq(appCatalogBrowseTotals.id, "public")),
	]);
	const actual = expected[0];
	if (!actual) throw new Error("Catalog count query returned no row");
	const expectedTotal = Number(actual.total);
	const expectedExploreTotal = Number(actual.exploreTotal);
	const storedTotal = stored[0]?.total ?? null;
	const storedExploreTotal = stored[0]?.exploreTotal ?? null;
	return {
		expectedTotal,
		expectedExploreTotal,
		storedTotal,
		storedExploreTotal,
		matches:
			storedTotal === expectedTotal &&
			storedExploreTotal === expectedExploreTotal,
	};
}
