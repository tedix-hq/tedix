import { and, eq, ne, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { appCatalog as schemaAppCatalog } from "../../schema/catalog";
import {
	type CatalogVisibilityOptions,
	catalogVisibilityConditions,
} from "./catalog-visibility";
import { catalogRunnableSql } from "./vendor-variant-sql";

export interface CatalogVendorVariantRow {
	id: string;
	slug: string | null;
	name: string;
	connectorType: string | null;
	status: string | null;
	baseUrl: string | null;
	mcpEndpointNormalized: string | null;
	mcpToolCount: number | null;
	mcpResourceCount: number | null;
	mcpPromptCount: number | null;
	primarySource: string | null;
	runnable: boolean;
}

const VARIANT_LIMIT = 20;

/**
 * Publicly visible same-vendor siblings of one catalog app (excluding the app
 * itself). One statement over the stored `vendor_key`, which the shadowed
 * refresh keeps equal to `catalogVendorKeySql`, so detail and list agree.
 */
export async function listCatalogVendorVariants(
	db: Database,
	app: { id: string; vendorKey: string | null },
	options: CatalogVisibilityOptions = {},
): Promise<CatalogVendorVariantRow[]> {
	if (app.vendorKey === null) return [];
	const postgres = coreStore(db) === "postgres";
	const appCatalog = coreTable(db, schemaAppCatalog);
	const storeListings = postgres
		? sql`catalog.app_catalog_store_listings`
		: sql`app_catalog_store_listings`;
	const rows = await db
		.select({
			id: appCatalog.id,
			slug: appCatalog.slug,
			name: appCatalog.name,
			connectorType: appCatalog.connectorType,
			status: appCatalog.status,
			baseUrl: appCatalog.baseUrl,
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			mcpToolCount: appCatalog.mcpToolCount,
			mcpResourceCount: appCatalog.mcpResourceCount,
			mcpPromptCount: appCatalog.mcpPromptCount,
			primarySource: sql<string | null>`(
				SELECT source FROM ${storeListings}
				WHERE catalog_app_id = ${sql.identifier("app_catalog")}.${sql.identifier("id")}
				ORDER BY CASE source
					WHEN 'official' THEN 0 WHEN 'tedix' THEN 1 WHEN 'chatgpt' THEN 2
					WHEN 'claude' THEN 3 WHEN 'community' THEN 4 WHEN 'manual' THEN 5
					ELSE 100 END, source
				LIMIT 1
			)`.as("primary_source"),
			runnable: sql<number>`${catalogRunnableSql(appCatalog)}`.as(
				"variant_runnable",
			),
		})
		.from(appCatalog)
		.where(
			and(
				ne(appCatalog.id, app.id),
				...catalogVisibilityConditions(db, appCatalog, options),
				eq(appCatalog.vendorKey, app.vendorKey),
			),
		)
		.orderBy(
			sql`${catalogRunnableSql(appCatalog)} DESC`,
			sql`coalesce(${appCatalog.mcpToolCount}, 0) DESC`,
			appCatalog.name,
			appCatalog.id,
		)
		.limit(VARIANT_LIMIT);
	return rows.map((row) => ({ ...row, runnable: Boolean(row.runnable) }));
}
