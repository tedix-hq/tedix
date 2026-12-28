import { and, asc, ne, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { appCatalog } from "../../schema-pg/tables/access";
import {
	buildHideShadowedVariantsCondition,
	catalogVisibilityConditions,
} from "./catalog-visibility";

export async function listPublicCatalogSitemapSlugs(
	db: Database,
): Promise<string[]> {
	const rows = await db
		.select({ slug: sql<string>`${appCatalog.slug}`.as("slug") })
		.from(appCatalog)
		.where(
			and(
				...catalogVisibilityConditions(appCatalog),
				buildHideShadowedVariantsCondition(db),
				ne(appCatalog.connectorType, "FIRST_PARTY_ECOSYSTEM"),
				ne(appCatalog.slug, ""),
			),
		)
		.orderBy(asc(appCatalog.name));
	return rows.map(({ slug }) => slug);
}
