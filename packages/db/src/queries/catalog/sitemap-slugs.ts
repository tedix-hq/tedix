import { and, asc, ne, sql } from "drizzle-orm";
import { coreStore } from "../../core-store/dialect";
import { catalogTables } from "./catalog-tables";
import type { DbClient as Database } from "../../client";
import {
	buildHideShadowedVariantsCondition,
	catalogVisibilityConditions,
} from "./catalog-visibility";

export async function listPublicCatalogSitemapSlugs(
	db: Database,
): Promise<string[]> {
	const { appCatalog } = catalogTables(db);
	const rows = await db
		.select({ slug: sql<string>`${appCatalog.slug}`.as("slug") })
		.from(
			coreStore(db) === "postgres"
				? appCatalog
				: sql`${appCatalog} INDEXED BY app_catalog_explore_name_idx`,
		)
		.where(
			and(
				...catalogVisibilityConditions(db, appCatalog),
				buildHideShadowedVariantsCondition(db),
				ne(appCatalog.connectorType, "FIRST_PARTY_ECOSYSTEM"),
				ne(appCatalog.slug, ""),
			),
		)
		.orderBy(asc(appCatalog.name));
	return rows.map(({ slug }) => slug);
}
