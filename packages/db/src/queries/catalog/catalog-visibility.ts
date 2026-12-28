import { and, type SQL, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { appCatalog } from "../../schema-pg/tables/access";
import {
	catalogAlias,
	catalogInventorySql,
	catalogPreparedSql,
	catalogRunnableSql,
	catalogVendorKeySql,
} from "./vendor-variant-sql";

type CatalogVisibilityColumns = Pick<
	typeof appCatalog,
	"developerType" | "isDiscoverable" | "status" | "reviewStatus"
>;

export interface CatalogVisibilityOptions {
	/** Include untrusted/non-discoverable/disabled apps (admin only). */
	includeAll?: boolean;
	/** Include apps whose review_status is not RELEASED (admin only). */
	includeUnreleased?: boolean;
}

/** The public catalog visibility filter used by list browsing. */
export function catalogVisibilityConditions(
	table: CatalogVisibilityColumns,
	options: CatalogVisibilityOptions = {},
): SQL[] {
	const conditions: SQL[] = [];
	if (!options.includeAll) {
		// Fixed literals let Postgres match the public browse partial indexes.
		conditions.push(
			sql`${table.developerType} IN ('TRUSTED_PARTNER', 'OAI', 'THIRD_PARTY')`,
		);
		conditions.push(sql`${table.isDiscoverable} = true`);
		conditions.push(sql`${table.status} = 'ENABLED'`);
	}
	if (!options.includeUnreleased) {
		conditions.push(sql`${table.reviewStatus} = 'RELEASED'`);
	}
	return conditions;
}

/**
 * A row teams can add hides every same-vendor row they cannot. Otherwise a
 * row is shadowed when it is non-runnable beside a runnable visible sibling,
 * has no inventory beside a stocked sibling, or is a stocked row that is not
 * its vendor's first card (plain slug first, then most stocked). A NULL vendor
 * key (no website or name) never matches.
 *
 * This scans the visible catalog with window functions, so public browsing
 * uses the precomputed flag maintained by `refreshCatalogShadowedVariants`.
 */
function shadowedCatalogIdsQuery(
	db: Database,
	options: CatalogVisibilityOptions = {},
) {
	const sibling = catalogAlias(appCatalog, "vendor_sibling");
	const prepared = sql`(CASE WHEN ${catalogPreparedSql(sibling)} THEN 1 ELSE 0 END)`;
	const vendorKey = catalogVendorKeySql(sibling);
	const inventory = catalogInventorySql(sibling);
	const runnable = sql`(CASE WHEN ${catalogRunnableSql(sibling)} THEN 1 ELSE 0 END)`;
	const stocked = sql`(CASE WHEN ${inventory} > 0 THEN 1 ELSE 0 END)`;
	// A NULL slug sorts first, ahead of plain slugs.
	const slugPattern = sql`(${sibling.slug} ~ '-[0-9]')`;
	const grouped = db
		.select({
			id: sql<string>`${sibling.id}`.as("grouped_id"),
			prepared: sql<number>`${prepared}`.as("grouped_prepared"),
			groupPrepared:
				sql<number>`max(${prepared}) OVER (PARTITION BY ${vendorKey})`.as(
					"group_prepared",
				),
			runnable: sql<number>`${runnable}`.as("grouped_runnable"),
			stocked: sql<number>`${stocked}`.as("grouped_stocked"),
			groupRunnable:
				sql<number>`max(${runnable}) OVER (PARTITION BY ${vendorKey}, ${prepared})`.as(
					"group_runnable",
				),
			groupStocked:
				sql<number>`max(${stocked}) OVER (PARTITION BY ${vendorKey}, ${prepared})`.as(
					"group_stocked",
				),
			rank: sql<number>`row_number() OVER (PARTITION BY ${vendorKey}, ${prepared} ORDER BY ${stocked} DESC, ${slugPattern} ASC NULLS FIRST, ${inventory} DESC, ${sibling.id} ASC)`.as(
				"group_rank",
			),
		})
		.from(sibling)
		.where(
			and(
				sql`${vendorKey} IS NOT NULL`,
				...catalogVisibilityConditions(sibling, options),
			),
		)
		.as("vendor_grouped");
	return db
		.select({ id: grouped.id })
		.from(grouped)
		.where(
			sql`(${grouped.prepared} = 0 AND ${grouped.groupPrepared} = 1) OR (${grouped.runnable} = 0 AND ${grouped.groupRunnable} = 1) OR (${grouped.stocked} = 0 AND ${grouped.groupStocked} = 1) OR (${grouped.stocked} = 1 AND ${grouped.rank} > 1)`,
		);
}

/**
 * List-filter condition: keep a row unless it is a shadowed vendor variant.
 *
 * Public visibility uses the precomputed `explore_shadowed` flag. When admin
 * options widen the sibling set, compute shadowing against that set instead.
 */
export function buildHideShadowedVariantsCondition(
	db: Database,
	options: CatalogVisibilityOptions = {},
): SQL {
	if (!options.includeAll && !options.includeUnreleased) {
		return sql`${appCatalog.exploreShadowed} = false`;
	}
	return sql`${appCatalog.id} NOT IN ${shadowedCatalogIdsQuery(db, options)}`;
}
